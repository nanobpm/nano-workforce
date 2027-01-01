## [0.368.0](https://github.com/nanobpm/nano-workforce/compare/v0.367.0...v0.368.0) (2027-01-01)

### Features

* close a partly delivered issue when follow-ups cover the rest ([#2112](https://github.com/nanobpm/nano-workforce/issues/2112)) ([6849359](https://github.com/nanobpm/nano-workforce/commit/6849359db143afab07d1f88c552e6b36f1597a69))

## [0.367.0](https://github.com/nanobpm/nano-workforce/compare/v0.366.3...v0.367.0) (2026-12-31)

### Features

* **ui:** add Slate, a compact look that follows light and dark mode ([#2104](https://github.com/nanobpm/nano-workforce/issues/2104)) ([bc8ce34](https://github.com/nanobpm/nano-workforce/commit/bc8ce34ed586b34e2a82d3bb059619ee27daa3ee))

### Bug Fixes

* release repo locks of PRs that landed through the merge queue ([#2102](https://github.com/nanobpm/nano-workforce/issues/2102)) ([92f42f0](https://github.com/nanobpm/nano-workforce/commit/92f42f033fbb22adb51611a432c088a45bd9116f)), references [#2099](https://github.com/nanobpm/nano-workforce/issues/2099)

## [0.366.3](https://github.com/nanobpm/nano-workforce/compare/v0.366.2...v0.366.3) (2026-12-31)

### Bug Fixes

* **convergence-loop:** end as merged when converge-fix-ci returns the merged-PR no-op ([#2101](https://github.com/nanobpm/nano-workforce/issues/2101)) ([735c470](https://github.com/nanobpm/nano-workforce/commit/735c470a86e79f0fb1d4ed0b02b438a13277cba6)), references [#2096](https://github.com/nanobpm/nano-workforce/issues/2096)

## [0.366.2](https://github.com/nanobpm/nano-workforce/compare/v0.366.1...v0.366.2) (2026-12-31)

### Code Refactoring

* **agentic:** drop the retired agentic_transcript tables ([#2100](https://github.com/nanobpm/nano-workforce/issues/2100)) ([2299ed0](https://github.com/nanobpm/nano-workforce/commit/2299ed0568c8c7f6259a63700e4f07b800b85a57)), references [#755](https://github.com/nanobpm/nano-workforce/issues/755) [#2087](https://github.com/nanobpm/nano-workforce/issues/2087)

## [0.366.1](https://github.com/nanobpm/nano-workforce/compare/v0.366.0...v0.366.1) (2026-12-31)

### Bug Fixes

* keep waiting while Mergify is testing a queued PR ([#2098](https://github.com/nanobpm/nano-workforce/issues/2098)) ([efdda2e](https://github.com/nanobpm/nano-workforce/commit/efdda2e390bbda0558113ee8db5ef2b145587367))

## [0.366.0](https://github.com/nanobpm/nano-workforce/compare/v0.365.1...v0.366.0) (2026-12-31)

### Features

* **incidents:** show and retry engine incidents of feature and epic runs ([#2094](https://github.com/nanobpm/nano-workforce/issues/2094)) ([e927323](https://github.com/nanobpm/nano-workforce/commit/e927323aa8f849316b3094bb5d83d2e4d3a8280f))

## [0.365.1](https://github.com/nanobpm/nano-workforce/compare/v0.365.0...v0.365.1) (2026-12-31)

### Bug Fixes

* read "closes it" as closing the issue only when it refers to one ([#2090](https://github.com/nanobpm/nano-workforce/issues/2090)) ([eba33c2](https://github.com/nanobpm/nano-workforce/commit/eba33c292469a1fee1f84bd701e201a483c0fbfc))

## [0.365.0](https://github.com/nanobpm/nano-workforce/compare/v0.364.1...v0.365.0) (2026-12-31)

### Features

* **cockpit:** read past sessions from engine history and retire the transcript store ([#2088](https://github.com/nanobpm/nano-workforce/issues/2088)) ([c806131](https://github.com/nanobpm/nano-workforce/commit/c806131adceee85efa24c7e35f02143a2f6902f0)), references [#755](https://github.com/nanobpm/nano-workforce/issues/755)

### Bug Fixes

* end queued agent jobs when their PR has already merged or closed ([#2092](https://github.com/nanobpm/nano-workforce/issues/2092)) ([51678ce](https://github.com/nanobpm/nano-workforce/commit/51678cee3c01fde6d5f8bf849bf33df3d1cd85be)), references [#2089](https://github.com/nanobpm/nano-workforce/issues/2089)

## [0.364.1](https://github.com/nanobpm/nano-workforce/compare/v0.364.0...v0.364.1) (2026-12-31)

### Bug Fixes

* wait for the slot gate's own instance before resolving its caller ([#2091](https://github.com/nanobpm/nano-workforce/issues/2091)) ([a14bab3](https://github.com/nanobpm/nano-workforce/commit/a14bab39284a5b3abf6bd3d98ca17adebe1fd128))

## [0.364.0](https://github.com/nanobpm/nano-workforce/compare/v0.363.0...v0.364.0) (2026-12-31)

### Features

* give runs a priority that orders agent jobs and held starts ([#2079](https://github.com/nanobpm/nano-workforce/issues/2079)) ([eecdb5f](https://github.com/nanobpm/nano-workforce/commit/eecdb5f68fb4a1bbe37c01cde07a6c9aff0db6ee))

## [0.363.0](https://github.com/nanobpm/nano-workforce/compare/v0.362.1...v0.363.0) (2026-12-30)

### Features

* **delivery-graph:** report node start/finish and next-poll times in graph progress ([#2081](https://github.com/nanobpm/nano-workforce/issues/2081)) ([7dccddb](https://github.com/nanobpm/nano-workforce/commit/7dccddb7ad31e5c3993f8e9462ee445fb1a50863))

## [0.362.1](https://github.com/nanobpm/nano-workforce/compare/v0.362.0...v0.362.1) (2026-12-30)

### Bug Fixes

* **friction:** read every page of jobs and incidents ([#2080](https://github.com/nanobpm/nano-workforce/issues/2080)) ([90fe5da](https://github.com/nanobpm/nano-workforce/commit/90fe5dae947e454b22646df71a4e7e96855e7187))

## [0.362.0](https://github.com/nanobpm/nano-workforce/compare/v0.361.1...v0.362.0) (2026-12-30)

### Features

* limit the PRs in flight per repo, with CI-queue backpressure ([#2075](https://github.com/nanobpm/nano-workforce/issues/2075)) ([f18f746](https://github.com/nanobpm/nano-workforce/commit/f18f74630b46881776735b15dcecaef897e2d9c0)), closes [#2052](https://github.com/nanobpm/nano-workforce/issues/2052)

## [0.361.1](https://github.com/nanobpm/nano-workforce/compare/v0.361.0...v0.361.1) (2026-12-30)

### Bug Fixes

* **deps:** update dependency @camunda8/orchestration-cluster-api to v11.0.0-alpha.79 ([#2071](https://github.com/nanobpm/nano-workforce/issues/2071)) ([4a15d22](https://github.com/nanobpm/nano-workforce/commit/4a15d22d11a6fd9b80ae55982666096bccf2b486))

## [0.361.0](https://github.com/nanobpm/nano-workforce/compare/v0.360.1...v0.361.0) (2026-12-28)

### Features

* recover the app on another machine from a backup, and allow one app per engine ([#2044](https://github.com/nanobpm/nano-workforce/issues/2044)) ([f15a541](https://github.com/nanobpm/nano-workforce/commit/f15a541fc2cc59ed44b9f2d287d301a2fca41def)), references [#2041](https://github.com/nanobpm/nano-workforce/issues/2041)

## [0.360.1](https://github.com/nanobpm/nano-workforce/compare/v0.360.0...v0.360.1) (2026-12-28)

### Bug Fixes

* report real worker capacity in the queue-wait alert ([#2070](https://github.com/nanobpm/nano-workforce/issues/2070)) ([5a3f1c4](https://github.com/nanobpm/nano-workforce/commit/5a3f1c48b8d3f013db1405a435ae2fdb4842cbbe))

## [0.360.0](https://github.com/nanobpm/nano-workforce/compare/v0.359.1...v0.360.0) (2026-12-28)

### Features

* harden draftUntilConverged before the first opt-in ([#2068](https://github.com/nanobpm/nano-workforce/issues/2068)) ([f3ea50c](https://github.com/nanobpm/nano-workforce/commit/f3ea50c6d7ed97880c62b8bb45a6ea4f0a47b8e1))

## [0.359.1](https://github.com/nanobpm/nano-workforce/compare/v0.359.0...v0.359.1) (2026-12-28)

### Bug Fixes

* select stop-gate tests by path instead of base name ([#2067](https://github.com/nanobpm/nano-workforce/issues/2067)) ([d11c803](https://github.com/nanobpm/nano-workforce/commit/d11c803952707ce852fcf4cad11192e71f3601fe))

## [0.359.0](https://github.com/nanobpm/nano-workforce/compare/v0.358.2...v0.359.0) (2026-12-28)

### Features

* keep the first-push draft until review converges ([#2057](https://github.com/nanobpm/nano-workforce/issues/2057)) ([2086478](https://github.com/nanobpm/nano-workforce/commit/2086478aba2380515d9236ea4459296f22b172d2))

## [0.358.2](https://github.com/nanobpm/nano-workforce/compare/v0.358.1...v0.358.2) (2026-12-28)

### Bug Fixes

* **merge:** ignore a cancelled check that is provably not required ([#2065](https://github.com/nanobpm/nano-workforce/issues/2065)) ([63a6ccd](https://github.com/nanobpm/nano-workforce/commit/63a6ccdc1434cb9fa99eca1897b2eb317c5facba))

## [0.358.1](https://github.com/nanobpm/nano-workforce/compare/v0.358.0...v0.358.1) (2026-12-27)

### Bug Fixes

* **auto-accept:** bind an auto-accepted closer-look verdict to the review body, not only the commit ([#2061](https://github.com/nanobpm/nano-workforce/issues/2061)) ([441ca46](https://github.com/nanobpm/nano-workforce/commit/441ca46f68e6a8072f74a1669738bac2d1fa6ed5)), closes [#2045](https://github.com/nanobpm/nano-workforce/issues/2045), references [#2045](https://github.com/nanobpm/nano-workforce/issues/2045)
* **merge:** hold a cancelled CI run pending while its replacement is queued ([#2056](https://github.com/nanobpm/nano-workforce/issues/2056)) ([303a8b2](https://github.com/nanobpm/nano-workforce/commit/303a8b2264bc83208da038d95ec891796f933d6e))

## [0.358.0](https://github.com/nanobpm/nano-workforce/compare/v0.357.1...v0.358.0) (2026-12-27)

### Features

* accept unquoted issue references in nwf start batch and sequence ([#2060](https://github.com/nanobpm/nano-workforce/issues/2060)) ([6d58baa](https://github.com/nanobpm/nano-workforce/commit/6d58baa8946bd052ae8a37ffe767836cc04299ae))

### Bug Fixes

* **merge:** rebase a PR Mergify drops for a conflict instead of blaming a person ([#2059](https://github.com/nanobpm/nano-workforce/issues/2059)) ([cf22af5](https://github.com/nanobpm/nano-workforce/commit/cf22af5d79e24212eb34d97ffde775933f74c290))

## [0.357.1](https://github.com/nanobpm/nano-workforce/compare/v0.357.0...v0.357.1) (2026-12-27)

### Bug Fixes

* **closer-look:** bind assessor acceptance to the review body, not only the commit ([#2050](https://github.com/nanobpm/nano-workforce/issues/2050)) ([3e671b6](https://github.com/nanobpm/nano-workforce/commit/3e671b60399da6c403edb40a43105c5a5a99a07f)), references [#1994](https://github.com/nanobpm/nano-workforce/issues/1994)

## [0.357.0](https://github.com/nanobpm/nano-workforce/compare/v0.356.7...v0.357.0) (2026-12-27)

### Features

* auto-fix diagnosable trial-merge failures before asking a human ([#2054](https://github.com/nanobpm/nano-workforce/issues/2054)) ([0d8c2be](https://github.com/nanobpm/nano-workforce/commit/0d8c2beb479b1731d5c32a0b265eaac63d8f59af)), references [#1998](https://github.com/nanobpm/nano-workforce/issues/1998)

## [0.356.7](https://github.com/nanobpm/nano-workforce/compare/v0.356.6...v0.356.7) (2026-12-27)

### Bug Fixes

* **delivery-graph:** release a skipped step's issue claims before its skip contract ([#2049](https://github.com/nanobpm/nano-workforce/issues/2049)) ([67ad759](https://github.com/nanobpm/nano-workforce/commit/67ad7595de427c602cd3ddbff6c7cf2efcb80098))

## [0.356.6](https://github.com/nanobpm/nano-workforce/compare/v0.356.5...v0.356.6) (2026-12-27)

### Bug Fixes

* **deps:** update dependency @camunda8/orchestration-cluster-api to v11.0.0-alpha.78 ([#1846](https://github.com/nanobpm/nano-workforce/issues/1846)) ([0b65cbd](https://github.com/nanobpm/nano-workforce/commit/0b65cbdcf4322589fb8f359080688453dde7458f))

## [0.356.5](https://github.com/nanobpm/nano-workforce/compare/v0.356.4...v0.356.5) (2026-12-27)

### Bug Fixes

* **activations:** prune abandoned open activation leases past retention ([#2046](https://github.com/nanobpm/nano-workforce/issues/2046)) ([f212dd0](https://github.com/nanobpm/nano-workforce/commit/f212dd08e07e2b73a89655966c5c7fcf431b08a8))
* **deps:** update dependency @nanobpm/urban to v1 ([#1900](https://github.com/nanobpm/nano-workforce/issues/1900)) ([3859fd4](https://github.com/nanobpm/nano-workforce/commit/3859fd44dd0c400cfb51e7bd6621d6afb3a0c5f2))

## [0.356.4](https://github.com/nanobpm/nano-workforce/compare/v0.356.3...v0.356.4) (2026-12-27)

### Bug Fixes

* run the stop gate on checkouts without node_modules ([#2043](https://github.com/nanobpm/nano-workforce/issues/2043)) ([918f537](https://github.com/nanobpm/nano-workforce/commit/918f5379af3f1fc91c7235d09c8606e48edc4ef2)), references [#2042](https://github.com/nanobpm/nano-workforce/issues/2042)

## [0.356.3](https://github.com/nanobpm/nano-workforce/compare/v0.356.2...v0.356.3) (2026-12-27)

### Bug Fixes

* make every external agent completion a structural allowlist ([#2037](https://github.com/nanobpm/nano-workforce/issues/2037)) ([6991d49](https://github.com/nanobpm/nano-workforce/commit/6991d496ed899932426f768cdf6d8c976dcd84c2))

## [0.356.2](https://github.com/nanobpm/nano-workforce/compare/v0.356.1...v0.356.2) (2026-12-27)

### Bug Fixes

* never hand a finished run's checkpoint to a later agent task ([#2040](https://github.com/nanobpm/nano-workforce/issues/2040)) ([6758c4a](https://github.com/nanobpm/nano-workforce/commit/6758c4ab0c7c0abf519828cf42631ecb1c3d685e)), closes [#2039](https://github.com/nanobpm/nano-workforce/issues/2039)

## [0.356.1](https://github.com/nanobpm/nano-workforce/compare/v0.356.0...v0.356.1) (2026-12-26)

### Bug Fixes

* settle interrupted batch starts and measure reopened issues against the right PR ([#2038](https://github.com/nanobpm/nano-workforce/issues/2038)) ([124324b](https://github.com/nanobpm/nano-workforce/commit/124324bffd19c049dfed4c8177e376db2ff39413))

## [0.356.0](https://github.com/nanobpm/nano-workforce/compare/v0.355.2...v0.356.0) (2026-12-26)

### Features

* plan and stage a batch of issues as conflict-free waves ([#2035](https://github.com/nanobpm/nano-workforce/issues/2035)) ([a18b9d6](https://github.com/nanobpm/nano-workforce/commit/a18b9d6a4fb44122d85a3a3e60abc87f55746a82))

## [0.355.2](https://github.com/nanobpm/nano-workforce/compare/v0.355.1...v0.355.2) (2026-12-26)

### Bug Fixes

* **followups:** close Deferred rows on every nwf close and observed-closed path ([#2032](https://github.com/nanobpm/nano-workforce/issues/2032)) ([5277fb3](https://github.com/nanobpm/nano-workforce/commit/5277fb3615a75a15748e1c84a7662ac0f68f0ad0)), closes [#2028](https://github.com/nanobpm/nano-workforce/issues/2028)

## [0.355.1](https://github.com/nanobpm/nano-workforce/compare/v0.355.0...v0.355.1) (2026-12-26)

### Bug Fixes

* **delivery-graph:** bridge supervisor push evidence to the <el>_prr reconcile step ([#2029](https://github.com/nanobpm/nano-workforce/issues/2029)) ([9dbecfb](https://github.com/nanobpm/nano-workforce/commit/9dbecfb31ceed0f3bf679d2373db40b0b254208b)), closes [#1323](https://github.com/nanobpm/nano-workforce/issues/1323)

## [0.355.0](https://github.com/nanobpm/nano-workforce/compare/v0.354.4...v0.355.0) (2026-12-26)

### Features

* **identity:** record a declared agent id on submits, answers and operator commands ([#2027](https://github.com/nanobpm/nano-workforce/issues/2027)) ([8dbf3f9](https://github.com/nanobpm/nano-workforce/commit/8dbf3f97998f9a234cf815e7db22a6421c2872df))

## [0.354.4](https://github.com/nanobpm/nano-workforce/compare/v0.354.3...v0.354.4) (2026-12-26)

### Bug Fixes

* **friction:** scale history cap, re-sweep promptly and bound lag while backlogged ([#2031](https://github.com/nanobpm/nano-workforce/issues/2031)) ([4e9581d](https://github.com/nanobpm/nano-workforce/commit/4e9581dad8dea4ca686b88643bfbe9c6f02da7ca))

## [0.354.3](https://github.com/nanobpm/nano-workforce/compare/v0.354.2...v0.354.3) (2026-12-26)

### Bug Fixes

* **deferred:** refresh the Deferred page from GitHub periodically ([#2026](https://github.com/nanobpm/nano-workforce/issues/2026)) ([a0466f6](https://github.com/nanobpm/nano-workforce/commit/a0466f65b0189a90d90bf69db213245b16f5c7de))

## [0.354.2](https://github.com/nanobpm/nano-workforce/compare/v0.354.1...v0.354.2) (2026-12-26)

### Bug Fixes

* **follow-ups:** harvest merged PRs with more than 250 commits ([#2022](https://github.com/nanobpm/nano-workforce/issues/2022)) ([9948987](https://github.com/nanobpm/nano-workforce/commit/9948987c8f29c6696a83f0182aaf8374f6aa4663))

## [0.354.1](https://github.com/nanobpm/nano-workforce/compare/v0.354.0...v0.354.1) (2026-12-26)

### Bug Fixes

* **delivery-graph:** move the missing-nodeInputs preflight to node sub-process entry ([#2019](https://github.com/nanobpm/nano-workforce/issues/2019)) ([ec67c3b](https://github.com/nanobpm/nano-workforce/commit/ec67c3b237202f761c013892cfba31b2821e5942)), closes [#866](https://github.com/nanobpm/nano-workforce/issues/866) [#866](https://github.com/nanobpm/nano-workforce/issues/866) [#866](https://github.com/nanobpm/nano-workforce/issues/866) [#866](https://github.com/nanobpm/nano-workforce/issues/866) [#866](https://github.com/nanobpm/nano-workforce/issues/866)

## [0.354.0](https://github.com/nanobpm/nano-workforce/compare/v0.353.1...v0.354.0) (2026-12-25)

### Features

* **lock:** extend the drainTimeout escalation to delivery-graph step lock waits ([#1981](https://github.com/nanobpm/nano-workforce/issues/1981)) ([7a09cae](https://github.com/nanobpm/nano-workforce/commit/7a09caeaeb57f3b53b7009d47ee17ae6a47d9360))

## [0.353.1](https://github.com/nanobpm/nano-workforce/compare/v0.353.0...v0.353.1) (2026-12-25)

### Bug Fixes

* **convergence:** resolve merge conflicts that appear while waiting for review ([#2016](https://github.com/nanobpm/nano-workforce/issues/2016)) ([14a634a](https://github.com/nanobpm/nano-workforce/commit/14a634a1061e68c1b5c6eed480e02328133ee04e)), closes [#2014](https://github.com/nanobpm/nano-workforce/issues/2014)

## [0.353.0](https://github.com/nanobpm/nano-workforce/compare/v0.352.1...v0.353.0) (2026-12-25)

### Features

* **sla:** resolve the exact checkout repo for checkpoints, and apply the queue limit to delivery nodes ([#2012](https://github.com/nanobpm/nano-workforce/issues/2012)) ([8976d09](https://github.com/nanobpm/nano-workforce/commit/8976d0981330f3564cf4d574ef09ecd956523a0b))

## [0.352.1](https://github.com/nanobpm/nano-workforce/compare/v0.352.0...v0.352.1) (2026-12-25)

### Bug Fixes

* **build:** publish npm-shrinkwrap.json in the pack and gate fresh dependency resolution ([#2011](https://github.com/nanobpm/nano-workforce/issues/2011)) ([3bdbfab](https://github.com/nanobpm/nano-workforce/commit/3bdbfab9f92bbd8b4c9d18a9bb4d5579ff7d5d6b))
* **merge-loop:** observe Mergify queue evictions ([#2007](https://github.com/nanobpm/nano-workforce/issues/2007)) ([bb57546](https://github.com/nanobpm/nano-workforce/commit/bb5754626faf9f29db35c896b88caaba0e7f4786)), closes [#2006](https://github.com/nanobpm/nano-workforce/issues/2006) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139)

## [0.352.0](https://github.com/nanobpm/nano-workforce/compare/v0.351.0...v0.352.0) (2026-12-25)

### Features

* **convergence:** disable the adversarial-review stage by default ([#2008](https://github.com/nanobpm/nano-workforce/issues/2008)) ([701a624](https://github.com/nanobpm/nano-workforce/commit/701a624bc03e524e1bcd95630d459d8d1a8e5986))
* **sla:** judge agent jobs by queue, progress and ceiling budgets ([#2002](https://github.com/nanobpm/nano-workforce/issues/2002)) ([001477c](https://github.com/nanobpm/nano-workforce/commit/001477c09296d3f8d6ae2452a6452c4dc56ce4b1)), closes [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891) [#891](https://github.com/nanobpm/nano-workforce/issues/891)

## [0.351.0](https://github.com/nanobpm/nano-workforce/compare/v0.350.0...v0.351.0) (2026-12-25)

### Features

* **fanout:** keep red-required-check heads out of the D3 trial merge ([#2005](https://github.com/nanobpm/nano-workforce/issues/2005)) ([c8cf2b5](https://github.com/nanobpm/nano-workforce/commit/c8cf2b592b11009e5bdaf16d8fae81731d266fc7))

## [0.350.0](https://github.com/nanobpm/nano-workforce/compare/v0.349.1...v0.350.0) (2026-12-25)

### Features

* **trial-merge:** escalate only on checks that regress under combination ([#1999](https://github.com/nanobpm/nano-workforce/issues/1999)) ([251f5f0](https://github.com/nanobpm/nano-workforce/commit/251f5f055f9f48cfad57d374b221b2c5f9cd0e87)), closes [#129](https://github.com/nanobpm/nano-workforce/issues/129)

## [0.349.1](https://github.com/nanobpm/nano-workforce/compare/v0.349.0...v0.349.1) (2026-12-25)

### Bug Fixes

* ignore code spans and HTML comments in task-list sub-issue discovery ([#1980](https://github.com/nanobpm/nano-workforce/issues/1980)) ([c3c0f73](https://github.com/nanobpm/nano-workforce/commit/c3c0f7395c545b0f1453c806666583fea8dda9c9)), closes [#N](https://github.com/nanobpm/nano-workforce/issues/N)

## [0.349.0](https://github.com/nanobpm/nano-workforce/compare/v0.348.0...v0.349.0) (2026-12-25)

### Features

* **identity:** two-user escalation e2e test and Camunda-compatibility note ([#2000](https://github.com/nanobpm/nano-workforce/issues/2000)) ([0b16d83](https://github.com/nanobpm/nano-workforce/commit/0b16d8332e1f2f5cbd237e05942fd939f213c164))
* **prompts:** state each planned task's acceptance kind ([#2001](https://github.com/nanobpm/nano-workforce/issues/2001)) ([a681e5b](https://github.com/nanobpm/nano-workforce/commit/a681e5b1e6dd4a97330c3e78366a097c699bdc9c)), closes [#214](https://github.com/nanobpm/nano-workforce/issues/214)

## [0.348.0](https://github.com/nanobpm/nano-workforce/compare/v0.347.0...v0.348.0) (2026-12-25)

### Features

* **follow-ups:** join an epic only once it is finished, as a member run after its last wave ([#1983](https://github.com/nanobpm/nano-workforce/issues/1983)) ([64c5b7a](https://github.com/nanobpm/nano-workforce/commit/64c5b7aed6f26f1b12f892e17434586e07b17da2)), closes [#1298](https://github.com/nanobpm/nano-workforce/issues/1298) [#1298](https://github.com/nanobpm/nano-workforce/issues/1298) [#1298](https://github.com/nanobpm/nano-workforce/issues/1298) [#1298](https://github.com/nanobpm/nano-workforce/issues/1298) [#1298](https://github.com/nanobpm/nano-workforce/issues/1298) [#1298](https://github.com/nanobpm/nano-workforce/issues/1298)
* **identity:** persist ownership before launch and authorize repository at PR enrollment ([#1988](https://github.com/nanobpm/nano-workforce/issues/1988)) ([8eb3635](https://github.com/nanobpm/nano-workforce/commit/8eb3635aa3714d079e610deef057d88da97cce39)), closes [#1940](https://github.com/nanobpm/nano-workforce/issues/1940)

### Bug Fixes

* **merge:** ignore a cancelled duplicate CI run when a sibling run succeeded ([#1989](https://github.com/nanobpm/nano-workforce/issues/1989)) ([cbffc2d](https://github.com/nanobpm/nano-workforce/commit/cbffc2d85f66e8d388a9bd9476812602a16cb17b))

### Performance Improvements

* **overlap:** bound opt-out sweep probes globally and re-arm resubmitted PRs ([#1993](https://github.com/nanobpm/nano-workforce/issues/1993)) ([f244889](https://github.com/nanobpm/nano-workforce/commit/f2448899d34a49fe355eaad92f50b559637a813d)), closes [#1936](https://github.com/nanobpm/nano-workforce/issues/1936)

### Code Refactoring

* **prompts:** slim the small agent prompts ([#1950](https://github.com/nanobpm/nano-workforce/issues/1950) step 2) ([#1987](https://github.com/nanobpm/nano-workforce/issues/1987)) ([95a724d](https://github.com/nanobpm/nano-workforce/commit/95a724dc250f8240c769053cad896bf635508cdd))

## [0.347.0](https://github.com/nanobpm/nano-workforce/compare/v0.346.1...v0.347.0) (2026-12-25)

### Features

* **activations:** job activation/timeout/reactivation ledger and page ([#1984](https://github.com/nanobpm/nano-workforce/issues/1984)) ([28e7644](https://github.com/nanobpm/nano-workforce/commit/28e76445d902782aa1efb55071472e4fbc0089b4))

### Code Refactoring

* **prompts:** slim escalation-steward.md and scope-classify.md ([#1990](https://github.com/nanobpm/nano-workforce/issues/1990)) ([5214206](https://github.com/nanobpm/nano-workforce/commit/5214206406d84d001760f17455f6cb09e81e50ba)), closes [#1704](https://github.com/nanobpm/nano-workforce/issues/1704) [#1358](https://github.com/nanobpm/nano-workforce/issues/1358) [#1636](https://github.com/nanobpm/nano-workforce/issues/1636) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702)
* **prompts:** slim feature.md and plan.md ([#1950](https://github.com/nanobpm/nano-workforce/issues/1950) step 2) ([#1991](https://github.com/nanobpm/nano-workforce/issues/1991)) ([0d8940b](https://github.com/nanobpm/nano-workforce/commit/0d8940baa5e55e3e49ea79d117497431dc03a9b4))

## [0.346.1](https://github.com/nanobpm/nano-workforce/compare/v0.346.0...v0.346.1) (2026-12-25)

### Documentation

* **spec:** make immediate escalation of terminal/absent no-result rounds permanent policy ([#1982](https://github.com/nanobpm/nano-workforce/issues/1982)) ([0fc1a5f](https://github.com/nanobpm/nano-workforce/commit/0fc1a5fca4b51c85e8aadc856481b6a6d57b5845))

## [0.346.0](https://github.com/nanobpm/nano-workforce/compare/v0.345.1...v0.346.0) (2026-12-24)

### Features

* **plan:** deterministic pre-plan sub-issue discovery worker ([#1967](https://github.com/nanobpm/nano-workforce/issues/1967)) ([684e1f0](https://github.com/nanobpm/nano-workforce/commit/684e1f0ad95edf1dbc3dba2e4f80a72a1130674c)), closes [#1954](https://github.com/nanobpm/nano-workforce/issues/1954) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N)

### Code Refactoring

* **prompts:** slim fix-ci.md and rebase.md ([#1950](https://github.com/nanobpm/nano-workforce/issues/1950) step 2) ([#1977](https://github.com/nanobpm/nano-workforce/issues/1977)) ([4a9226f](https://github.com/nanobpm/nano-workforce/commit/4a9226f9b65e56df190cb40dc62469f903cb5882)), closes [#1140](https://github.com/nanobpm/nano-workforce/issues/1140) [#1972](https://github.com/nanobpm/nano-workforce/issues/1972)
* **prompts:** slim review-round.md ([#1950](https://github.com/nanobpm/nano-workforce/issues/1950) step 2) ([#1976](https://github.com/nanobpm/nano-workforce/issues/1976)) ([fbe3a5d](https://github.com/nanobpm/nano-workforce/commit/fbe3a5d7b586d7d1fc21e24286f3561cdfbe2aa3)), closes [#1970](https://github.com/nanobpm/nano-workforce/issues/1970)

## [0.345.1](https://github.com/nanobpm/nano-workforce/compare/v0.345.0...v0.345.1) (2026-12-24)

### Code Refactoring

* **prompts:** single source for shared prompt blocks, fix push/auth contradictions ([#1975](https://github.com/nanobpm/nano-workforce/issues/1975)) ([77b9e39](https://github.com/nanobpm/nano-workforce/commit/77b9e39c08db84f320d33a5691565bce29980b8c)), closes [#1950](https://github.com/nanobpm/nano-workforce/issues/1950)

## [0.345.0](https://github.com/nanobpm/nano-workforce/compare/v0.344.1...v0.345.0) (2026-12-24)

### Features

* **harness:** deterministic stop gate before an implementing agent may finish ([#1956](https://github.com/nanobpm/nano-workforce/issues/1956)) ([90ca0d5](https://github.com/nanobpm/nano-workforce/commit/90ca0d5fca3bc882f1be1e076f9e09e730ba2cf0)), closes [#1947](https://github.com/nanobpm/nano-workforce/issues/1947)

## [0.344.1](https://github.com/nanobpm/nano-workforce/compare/v0.344.0...v0.344.1) (2026-12-24)

### Bug Fixes

* **merge:** resolve a refused or ambiguous merge-loop create without an operator ([#1964](https://github.com/nanobpm/nano-workforce/issues/1964)) ([749383b](https://github.com/nanobpm/nano-workforce/commit/749383b96235ea236bb5977a22246d8621569086)), closes [#1963](https://github.com/nanobpm/nano-workforce/issues/1963)

## [0.344.0](https://github.com/nanobpm/nano-workforce/compare/v0.343.0...v0.344.0) (2026-12-24)

### Features

* **guards:** enforce prompt-only hard rules in code (part of [#1951](https://github.com/nanobpm/nano-workforce/issues/1951)) ([#1962](https://github.com/nanobpm/nano-workforce/issues/1962)) ([f5557eb](https://github.com/nanobpm/nano-workforce/commit/f5557eb84171e0ee37ff10f812795f8136a5684d))

## [0.343.0](https://github.com/nanobpm/nano-workforce/compare/v0.342.1...v0.343.0) (2026-12-24)

### Features

* **review:** one per-repo review guide shared by Copilot and every nwf reviewer ([#1961](https://github.com/nanobpm/nano-workforce/issues/1961)) ([0caa839](https://github.com/nanobpm/nano-workforce/commit/0caa839ef0c42265b7775ef7c8a1340a757a6368)), closes [#1948](https://github.com/nanobpm/nano-workforce/issues/1948)

### Documentation

* **agents:** slim AGENTS.md to what agents can't learn from code or gates ([#1955](https://github.com/nanobpm/nano-workforce/issues/1955)) ([7677f49](https://github.com/nanobpm/nano-workforce/commit/7677f49d7b5c4970f27ca91d58a04e2bf03f3837)), closes [#1949](https://github.com/nanobpm/nano-workforce/issues/1949) [#1949](https://github.com/nanobpm/nano-workforce/issues/1949) [#1949](https://github.com/nanobpm/nano-workforce/issues/1949) [#1949](https://github.com/nanobpm/nano-workforce/issues/1949) [#1949](https://github.com/nanobpm/nano-workforce/issues/1949) [#1949](https://github.com/nanobpm/nano-workforce/issues/1949)

## [0.342.1](https://github.com/nanobpm/nano-workforce/compare/v0.342.0...v0.342.1) (2026-12-24)

### Bug Fixes

* **friction:** scale the agent-instance byte cap with the backlog page budget ([#1953](https://github.com/nanobpm/nano-workforce/issues/1953)) ([8b5f64e](https://github.com/nanobpm/nano-workforce/commit/8b5f64e96b033a9cdc1754787b041e4c72640625)), closes [#1952](https://github.com/nanobpm/nano-workforce/issues/1952)

## [0.342.0](https://github.com/nanobpm/nano-workforce/compare/v0.341.1...v0.342.0) (2026-12-23)

### Features

* multi-player identity — submitters, answerers and escalation owners from engine identity ([#1908](https://github.com/nanobpm/nano-workforce/issues/1908)) ([fe89160](https://github.com/nanobpm/nano-workforce/commit/fe89160687d81803adfc799cfad44e064784d86c)), closes [#1189](https://github.com/nanobpm/nano-workforce/issues/1189) [#1189](https://github.com/nanobpm/nano-workforce/issues/1189) [#1910](https://github.com/nanobpm/nano-workforce/issues/1910)

## [0.341.1](https://github.com/nanobpm/nano-workforce/compare/v0.341.0...v0.341.1) (2026-12-23)

### Bug Fixes

* **merge-loop:** clear escalation context when the merge loop re-arms ([#1943](https://github.com/nanobpm/nano-workforce/issues/1943)) ([a27d565](https://github.com/nanobpm/nano-workforce/commit/a27d565cb7f5300deacffe52c514e3d46bdbcfac)), closes [#1854](https://github.com/nanobpm/nano-workforce/issues/1854)

## [0.341.0](https://github.com/nanobpm/nano-workforce/compare/v0.340.0...v0.341.0) (2026-12-23)

### Features

* **delivery-graph:** shared delivery-human cell for human nodes ([#1935](https://github.com/nanobpm/nano-workforce/issues/1935)) ([66a408f](https://github.com/nanobpm/nano-workforce/commit/66a408f8afef4647a130488700998f70a419e49f)), closes [#1916](https://github.com/nanobpm/nano-workforce/issues/1916)

## [0.340.0](https://github.com/nanobpm/nano-workforce/compare/v0.339.4...v0.340.0) (2026-12-23)

### Features

* **close-intent:** record close-attempt timings to measure the close lease ([#1928](https://github.com/nanobpm/nano-workforce/issues/1928)) ([f52b491](https://github.com/nanobpm/nano-workforce/commit/f52b491f1b691d41b91c84e54d7777ec79ae744f))

### Bug Fixes

* **merge:** classify push refusals from captured git push stderr ([#1933](https://github.com/nanobpm/nano-workforce/issues/1933)) ([60c277f](https://github.com/nanobpm/nano-workforce/commit/60c277f1718bf33854b69ac6fb17fa69da2062d4)), closes [#1845](https://github.com/nanobpm/nano-workforce/issues/1845)

### Performance Improvements

* **submit:** skip overlap detection when overlap ordering is off ([#1934](https://github.com/nanobpm/nano-workforce/issues/1934)) ([8b1a1e0](https://github.com/nanobpm/nano-workforce/commit/8b1a1e0f09c1141fcb398a476250b1dcab7ded53)), closes [#1931](https://github.com/nanobpm/nano-workforce/issues/1931)

## [0.339.4](https://github.com/nanobpm/nano-workforce/compare/v0.339.3...v0.339.4) (2026-12-23)

### Bug Fixes

* **merge:** guard withdrawal replay, landed-probe classification and evidence promotion ([#1925](https://github.com/nanobpm/nano-workforce/issues/1925)) ([2edffe9](https://github.com/nanobpm/nano-workforce/commit/2edffe9cdc9f09d9b20d46b078a5efd040eef0cd)), closes [#1886](https://github.com/nanobpm/nano-workforce/issues/1886)

## [0.339.3](https://github.com/nanobpm/nano-workforce/compare/v0.339.2...v0.339.3) (2026-12-23)

### Bug Fixes

* **scope:** keep mid-reopen revocations and abandonments on a failed reopen's rollback ([#1927](https://github.com/nanobpm/nano-workforce/issues/1927)) ([f6cb27f](https://github.com/nanobpm/nano-workforce/commit/f6cb27f781354a03ec0a4f870436659755cdd289)), closes [#1890](https://github.com/nanobpm/nano-workforce/issues/1890)

## [0.339.2](https://github.com/nanobpm/nano-workforce/compare/v0.339.1...v0.339.2) (2026-12-23)

### Bug Fixes

* let the delivered-issue settle own the split-parent operator task ([#1921](https://github.com/nanobpm/nano-workforce/issues/1921)) ([b8de4c3](https://github.com/nanobpm/nano-workforce/commit/b8de4c30ee1ff8a32e382d9d80bf72638397e461)), closes [#1889](https://github.com/nanobpm/nano-workforce/issues/1889)

### Documentation

* make renumber-on-merge the single migration-prefix policy in AGENTS.md ([#1923](https://github.com/nanobpm/nano-workforce/issues/1923)) ([7ac3fbf](https://github.com/nanobpm/nano-workforce/commit/7ac3fbf52c6ba4870b4677d5815b030b31f1ce1f)), closes [#1912](https://github.com/nanobpm/nano-workforce/issues/1912)

## [0.339.1](https://github.com/nanobpm/nano-workforce/compare/v0.339.0...v0.339.1) (2026-12-23)

### Bug Fixes

* **convergence:** anchor the churn-reset cutoff on reviewed heads with a skew tolerance ([#1920](https://github.com/nanobpm/nano-workforce/issues/1920)) ([44fcc6e](https://github.com/nanobpm/nano-workforce/commit/44fcc6eca9cc21b724116ea14583f12c7eef8ec8)), closes [#1875](https://github.com/nanobpm/nano-workforce/issues/1875)

## [0.339.0](https://github.com/nanobpm/nano-workforce/compare/v0.338.1...v0.339.0) (2026-12-23)

### Features

* **delivery-graph:** shared delivery-connector cell for connector nodes ([#1917](https://github.com/nanobpm/nano-workforce/issues/1917)) ([1c554e6](https://github.com/nanobpm/nano-workforce/commit/1c554e6c5b0e0a78b76e241a1948cfcdff30edab)), closes [#1916](https://github.com/nanobpm/nano-workforce/issues/1916)

## [0.338.1](https://github.com/nanobpm/nano-workforce/compare/v0.338.0...v0.338.1) (2026-12-23)

### Bug Fixes

* **poller:** withdraw and re-request a stuck or dead Copilot review ([#1915](https://github.com/nanobpm/nano-workforce/issues/1915)) ([adc5c38](https://github.com/nanobpm/nano-workforce/commit/adc5c38a73833fe7dc7c1154d5701ea7439bce5f)), closes [#1914](https://github.com/nanobpm/nano-workforce/issues/1914)

## [0.338.0](https://github.com/nanobpm/nano-workforce/compare/v0.337.0...v0.338.0) (2026-12-22)

### Features

* **convergence:** after churn, address the class of defect instead of single findings ([#1913](https://github.com/nanobpm/nano-workforce/issues/1913)) ([6b70fd8](https://github.com/nanobpm/nano-workforce/commit/6b70fd83fc5336c7fc666c45b4d065af0987c1f2)), closes [#1871](https://github.com/nanobpm/nano-workforce/issues/1871)

## [0.337.0](https://github.com/nanobpm/nano-workforce/compare/v0.336.0...v0.337.0) (2026-12-22)

### Features

* **convergence:** keep operator design rulings binding for later rounds and answers ([#1899](https://github.com/nanobpm/nano-workforce/issues/1899)) ([95c8f5b](https://github.com/nanobpm/nano-workforce/commit/95c8f5b52c8b1eae400875ad89e36515fe6c625a)), closes [#1870](https://github.com/nanobpm/nano-workforce/issues/1870)
* **delivery-graph:** enroll converge/merge agent nodes via converge-cell ([#1907](https://github.com/nanobpm/nano-workforce/issues/1907)) ([0484190](https://github.com/nanobpm/nano-workforce/commit/0484190e236d16a0e9e1ebfdb1c0e3bb2f44fe93)), closes [#1813](https://github.com/nanobpm/nano-workforce/issues/1813)

## [0.336.0](https://github.com/nanobpm/nano-workforce/compare/v0.335.0...v0.336.0) (2026-12-22)

### Features

* **compute:** persist implement-cell child process to plan-task link for attribution ([#1906](https://github.com/nanobpm/nano-workforce/issues/1906)) ([b6e2214](https://github.com/nanobpm/nano-workforce/commit/b6e2214cedd4df6f83e11b5985f7496232c1f17b)), closes [#1624](https://github.com/nanobpm/nano-workforce/issues/1624)

## [0.335.0](https://github.com/nanobpm/nano-workforce/compare/v0.334.3...v0.335.0) (2026-12-22)

### Features

* **compute:** type the compute attribution report response schemas ([#1904](https://github.com/nanobpm/nano-workforce/issues/1904)) ([fc39f78](https://github.com/nanobpm/nano-workforce/commit/fc39f78ee12558d99217a003ba1021ddfb2dbef3)), closes [#1625](https://github.com/nanobpm/nano-workforce/issues/1625)

### Bug Fixes

* **scope:** harden scope-ruling ledger provenance and freshness ([#1896](https://github.com/nanobpm/nano-workforce/issues/1896)) ([d32daab](https://github.com/nanobpm/nano-workforce/commit/d32daab841a7ceef2ada98a12067a2257a6a0dc1)), closes [#1821](https://github.com/nanobpm/nano-workforce/issues/1821)

## [0.334.3](https://github.com/nanobpm/nano-workforce/compare/v0.334.2...v0.334.3) (2026-12-22)

### Bug Fixes

* **issue-settle:** close the open findings deferred from PR 1527 ([#1898](https://github.com/nanobpm/nano-workforce/issues/1898)) ([374a0b5](https://github.com/nanobpm/nano-workforce/commit/374a0b515cd701068b2fed139f81031892b8bbf7)), closes [#1748](https://github.com/nanobpm/nano-workforce/issues/1748)

## [0.334.2](https://github.com/nanobpm/nano-workforce/compare/v0.334.1...v0.334.2) (2026-12-22)

### Bug Fixes

* adopt an interrupted issue-delivery settle by its claim token value ([#1895](https://github.com/nanobpm/nano-workforce/issues/1895)) ([98b029f](https://github.com/nanobpm/nano-workforce/commit/98b029f89965934ddda000d6faa085d61d20009b)), closes [#1534](https://github.com/nanobpm/nano-workforce/issues/1534)
* **convergence:** clear stale closer-look state and stop waiting on a reviewed head ([#1888](https://github.com/nanobpm/nano-workforce/issues/1888)) ([7d784d4](https://github.com/nanobpm/nano-workforce/commit/7d784d40fd5edb0e17a92b452f27bcfe340216fd)), closes [#1880](https://github.com/nanobpm/nano-workforce/issues/1880)

## [0.334.1](https://github.com/nanobpm/nano-workforce/compare/v0.334.0...v0.334.1) (2026-12-22)

### Bug Fixes

* **readiness:** settle an issue left open after its feature run delivered ([#1527](https://github.com/nanobpm/nano-workforce/issues/1527)) ([e72f67e](https://github.com/nanobpm/nano-workforce/commit/e72f67e0d75cba66827c5a7e2d6ea351289ec416)), closes [#1511](https://github.com/nanobpm/nano-workforce/issues/1511)
* **scope:** pass all live operator rulings to the scope classifier ([#1809](https://github.com/nanobpm/nano-workforce/issues/1809)) ([f99cef5](https://github.com/nanobpm/nano-workforce/commit/f99cef5b428255cf217e1cc769e2cc3bb8aa13f5)), closes [#1794](https://github.com/nanobpm/nano-workforce/issues/1794)

## [0.334.0](https://github.com/nanobpm/nano-workforce/compare/v0.333.5...v0.334.0) (2026-12-22)

### Features

* persist the adopted replacement PR as the delivery graph's bound pr fact ([#1892](https://github.com/nanobpm/nano-workforce/issues/1892)) ([51d0276](https://github.com/nanobpm/nano-workforce/commit/51d0276caba7958ab82fd64a90b8b04ad241cabc)), closes [#1887](https://github.com/nanobpm/nano-workforce/issues/1887)

### Bug Fixes

* **merge:** handle merge-queue removals by reason ([#1466](https://github.com/nanobpm/nano-workforce/issues/1466)) ([b0b60a0](https://github.com/nanobpm/nano-workforce/commit/b0b60a0ed2a015de446e1d722d9a853d22d8d6b6)), closes [#1465](https://github.com/nanobpm/nano-workforce/issues/1465)

## [0.333.5](https://github.com/nanobpm/nano-workforce/compare/v0.333.4...v0.333.5) (2026-12-22)

### Bug Fixes

* **delivery:** resolve waits on closed-unmerged PRs and settle completed orphaned graphs ([#1885](https://github.com/nanobpm/nano-workforce/issues/1885)) ([848b34c](https://github.com/nanobpm/nano-workforce/commit/848b34cc0fb152dfc3b3a0ad89ddafa5e0fe8d5c)), closes [#1884](https://github.com/nanobpm/nano-workforce/issues/1884)

## [0.333.4](https://github.com/nanobpm/nano-workforce/compare/v0.333.3...v0.333.4) (2026-12-22)

### Bug Fixes

* **convergence:** re-escalate an answered closer-look instead of parking the run taskless ([#1882](https://github.com/nanobpm/nano-workforce/issues/1882)) ([49b2a81](https://github.com/nanobpm/nano-workforce/commit/49b2a8129d87f3eba6d8c4f64e48aec419d1265b)), closes [#1881](https://github.com/nanobpm/nano-workforce/issues/1881)

## [0.333.3](https://github.com/nanobpm/nano-workforce/compare/v0.333.2...v0.333.3) (2026-12-22)

### Bug Fixes

* **convergence:** review the final head before the round cap escalates ([#1879](https://github.com/nanobpm/nano-workforce/issues/1879)) ([ecbe96f](https://github.com/nanobpm/nano-workforce/commit/ecbe96f531893ea482e5a71a7fab56156f227d35)), closes [#1876](https://github.com/nanobpm/nano-workforce/issues/1876)

## [0.333.2](https://github.com/nanobpm/nano-workforce/compare/v0.333.1...v0.333.2) (2026-12-22)

### Bug Fixes

* **agentic:** scope fresh relay streams before the attempt ledger catches up ([#1877](https://github.com/nanobpm/nano-workforce/issues/1877)) ([efce4fd](https://github.com/nanobpm/nano-workforce/commit/efce4fda5ba2707e0336ae9d8a58a9a98abff98e)), closes [#1874](https://github.com/nanobpm/nano-workforce/issues/1874)

## [0.333.1](https://github.com/nanobpm/nano-workforce/compare/v0.333.0...v0.333.1) (2026-12-22)

### Bug Fixes

* **convergence:** detect review churn from review threads, not round summaries ([#1873](https://github.com/nanobpm/nano-workforce/issues/1873)) ([6070054](https://github.com/nanobpm/nano-workforce/commit/60700541fe118e482bde31e1e546fe574e38f8a2)), closes [#1869](https://github.com/nanobpm/nano-workforce/issues/1869)

## [0.333.0](https://github.com/nanobpm/nano-workforce/compare/v0.332.0...v0.333.0) (2026-12-22)

### Features

* reconcile close intents in review-wait, liveness, progress, reconverge and wave-gate paths ([#1864](https://github.com/nanobpm/nano-workforce/issues/1864)) ([833d863](https://github.com/nanobpm/nano-workforce/commit/833d8638133f6d5a658416b2d249c1ef5b8616c4)), closes [#1856](https://github.com/nanobpm/nano-workforce/issues/1856)

### Performance Improvements

* **readiness:** wake blocked runs on merge instead of waiting out the back-off ([#1867](https://github.com/nanobpm/nano-workforce/issues/1867)) ([5b610b4](https://github.com/nanobpm/nano-workforce/commit/5b610b43cbfe1ca9dd2f8390d99aff0ce5191317)), closes [#1808](https://github.com/nanobpm/nano-workforce/issues/1808)
* **submit:** reuse GitHub connections, fail fast on connect, log submit step timings ([#1859](https://github.com/nanobpm/nano-workforce/issues/1859)) ([dce7984](https://github.com/nanobpm/nano-workforce/commit/dce79844a38dcd61af9bb798e29818fa183ccc1d)), closes [#1858](https://github.com/nanobpm/nano-workforce/issues/1858) [#1858](https://github.com/nanobpm/nano-workforce/issues/1858)

## [0.332.0](https://github.com/nanobpm/nano-workforce/compare/v0.331.0...v0.332.0) (2026-12-22)

### Features

* **compute:** drill from expensive executions to Agent History ([#1855](https://github.com/nanobpm/nano-workforce/issues/1855)) ([9b4d939](https://github.com/nanobpm/nano-workforce/commit/9b4d9393e71d0eea200e85ef684545ff68d2c007)), closes [#1560](https://github.com/nanobpm/nano-workforce/issues/1560)

## [0.331.0](https://github.com/nanobpm/nano-workforce/compare/v0.330.1...v0.331.0) (2026-12-22)

### Features

* **urban:** classify completeJob failures at the completion seam ([#1862](https://github.com/nanobpm/nano-workforce/issues/1862)) ([625447f](https://github.com/nanobpm/nano-workforce/commit/625447ffbe58d6a71ddeed6c45d278e0aff1167f)), closes [#1727](https://github.com/nanobpm/nano-workforce/issues/1727)

## [0.330.1](https://github.com/nanobpm/nano-workforce/compare/v0.330.0...v0.330.1) (2026-12-22)

### Bug Fixes

* **convergence:** never replay a round-cap answer and bound adjudication replays ([#1861](https://github.com/nanobpm/nano-workforce/issues/1861)) ([56d303a](https://github.com/nanobpm/nano-workforce/commit/56d303a9362c259fe8a9adb2c5dd9aab7f2ffcb9)), closes [#1860](https://github.com/nanobpm/nano-workforce/issues/1860)

## [0.330.0](https://github.com/nanobpm/nano-workforce/compare/v0.329.1...v0.330.0) (2026-12-22)

### Features

* **merge:** replace the reopen-marker protocol with a close-intent state machine ([#1791](https://github.com/nanobpm/nano-workforce/issues/1791)) ([652491d](https://github.com/nanobpm/nano-workforce/commit/652491d5e335761f38c99d57c1cefd23fe6a4ec2)), closes [#1782](https://github.com/nanobpm/nano-workforce/issues/1782)

## [0.329.1](https://github.com/nanobpm/nano-workforce/compare/v0.329.0...v0.329.1) (2026-12-21)

### Bug Fixes

* **merge-loop:** route guidance answers on failing-check and queue escalations to a fix agent ([#1853](https://github.com/nanobpm/nano-workforce/issues/1853)) ([e19683f](https://github.com/nanobpm/nano-workforce/commit/e19683f2f7dcdd2d908c1796d8f9e950f9a5cac5)), closes [#1852](https://github.com/nanobpm/nano-workforce/issues/1852)

## [0.329.0](https://github.com/nanobpm/nano-workforce/compare/v0.328.0...v0.329.0) (2026-12-21)

### Features

* **delivery-graph:** compile the agent node's work-SLA loop as a callActivity into agent-work-sla ([#1849](https://github.com/nanobpm/nano-workforce/issues/1849)) ([4be5294](https://github.com/nanobpm/nano-workforce/commit/4be52943b00596c8950ddaee5dae54dc53ca51d8)), closes [#1814](https://github.com/nanobpm/nano-workforce/issues/1814)

## [0.328.0](https://github.com/nanobpm/nano-workforce/compare/v0.327.0...v0.328.0) (2026-12-21)

### Features

* **claim:** claim every closing target of a delivery step and adopted plan sub-issues ([#1844](https://github.com/nanobpm/nano-workforce/issues/1844)) ([6390f78](https://github.com/nanobpm/nano-workforce/commit/6390f784ea8b52a3632870973344eb36ff91c700)), closes [#1795](https://github.com/nanobpm/nano-workforce/issues/1795)

## [0.327.0](https://github.com/nanobpm/nano-workforce/compare/v0.326.0...v0.327.0) (2026-12-21)

### Features

* **agentic:** declare SECURE agentic mode and e2e remote /agentic through a released gateway ([#1848](https://github.com/nanobpm/nano-workforce/issues/1848)) ([ddff1d9](https://github.com/nanobpm/nano-workforce/commit/ddff1d9dbec9258048685805783702a392bf1ad4)), closes [#1726](https://github.com/nanobpm/nano-workforce/issues/1726)

## [0.326.0](https://github.com/nanobpm/nano-workforce/compare/v0.325.0...v0.326.0) (2026-12-21)

### Features

* **delivery-graph:** compile wait nodes as a callActivity into the wait-probe cell ([#1839](https://github.com/nanobpm/nano-workforce/issues/1839)) ([a8b5842](https://github.com/nanobpm/nano-workforce/commit/a8b584232ff60da919835bb418ac1b13f68bd797)), closes [#1812](https://github.com/nanobpm/nano-workforce/issues/1812)

## [0.325.0](https://github.com/nanobpm/nano-workforce/compare/v0.324.6...v0.325.0) (2026-12-21)

### Features

* **capacity:** bind hostMemory ingest to a per-host identity key ([#1843](https://github.com/nanobpm/nano-workforce/issues/1843)) ([32477b2](https://github.com/nanobpm/nano-workforce/commit/32477b264221c2cb729c9f9b01a0283a0c567d03)), closes [#1833](https://github.com/nanobpm/nano-workforce/issues/1833)

## [0.324.6](https://github.com/nanobpm/nano-workforce/compare/v0.324.5...v0.324.6) (2026-12-21)

### Bug Fixes

* **follow-ups:** recover lost launches and close comments across crash and restart ([#1838](https://github.com/nanobpm/nano-workforce/issues/1838)) ([b9304a4](https://github.com/nanobpm/nano-workforce/commit/b9304a4bd4dc1c6c92e435695868196622640d73)), closes [#1413](https://github.com/nanobpm/nano-workforce/issues/1413) [#1413](https://github.com/nanobpm/nano-workforce/issues/1413)

## [0.324.5](https://github.com/nanobpm/nano-workforce/compare/v0.324.4...v0.324.5) (2026-12-21)

### Bug Fixes

* **merge:** widen policy-refusal detection over network noise in rebase-failure classification ([#1840](https://github.com/nanobpm/nano-workforce/issues/1840)) ([5e0f158](https://github.com/nanobpm/nano-workforce/commit/5e0f158c53bba663bdd8d8bd0b0b2c475d405722)), closes [#1826](https://github.com/nanobpm/nano-workforce/issues/1826) [#1826](https://github.com/nanobpm/nano-workforce/issues/1826) [#1826](https://github.com/nanobpm/nano-workforce/issues/1826) [#1826](https://github.com/nanobpm/nano-workforce/issues/1826) [#1826](https://github.com/nanobpm/nano-workforce/issues/1826)

## [0.324.4](https://github.com/nanobpm/nano-workforce/compare/v0.324.3...v0.324.4) (2026-12-21)

### Performance Improvements

* **friction:** bound retention and index friction_expired_signals ([#1842](https://github.com/nanobpm/nano-workforce/issues/1842)) ([0a53f0d](https://github.com/nanobpm/nano-workforce/commit/0a53f0d23a2ac82ce2c858d3f96f9746cd204188)), closes [#1837](https://github.com/nanobpm/nano-workforce/issues/1837)

## [0.324.3](https://github.com/nanobpm/nano-workforce/compare/v0.324.2...v0.324.3) (2026-12-21)

### Bug Fixes

* **deps:** update dependency @camunda8/orchestration-cluster-api to v11.0.0-alpha.68 ([#1531](https://github.com/nanobpm/nano-workforce/issues/1531)) ([0a58c7b](https://github.com/nanobpm/nano-workforce/commit/0a58c7b128f7610a3a6ecb92446acffb13a0bef9))
* **friction:** drain the [#carry](https://github.com/nanobpm/nano-workforce/issues/carry) chain and catch up a backlogged sweep ([#1832](https://github.com/nanobpm/nano-workforce/issues/1832)) ([f20b5d0](https://github.com/nanobpm/nano-workforce/commit/f20b5d087023c64288502b7d911dbf18bb08b319)), closes [#1831](https://github.com/nanobpm/nano-workforce/issues/1831)

## [0.324.2](https://github.com/nanobpm/nano-workforce/compare/v0.324.1...v0.324.2) (2026-12-21)

### Bug Fixes

* **follow-ups:** reconcile unfinished review-task claims after a crash ([#1834](https://github.com/nanobpm/nano-workforce/issues/1834)) ([4bd82ec](https://github.com/nanobpm/nano-workforce/commit/4bd82ec6d448a726ec50390ca364b3829bf22df7)), closes [#1299](https://github.com/nanobpm/nano-workforce/issues/1299)
* **merge-loop:** bind dead-end landing evidence to the branch revision ([#1805](https://github.com/nanobpm/nano-workforce/issues/1805)) ([d76c35e](https://github.com/nanobpm/nano-workforce/commit/d76c35ebcc2ccec2e62928d0b7d70e6ffda2e473)), closes [#1777](https://github.com/nanobpm/nano-workforce/issues/1777)

## [0.324.1](https://github.com/nanobpm/nano-workforce/compare/v0.324.0...v0.324.1) (2026-12-21)

### Bug Fixes

* **friction:** derive the sweep tick from durable state so restarts don't bypass the interval ([#1836](https://github.com/nanobpm/nano-workforce/issues/1836)) ([e1b3ae4](https://github.com/nanobpm/nano-workforce/commit/e1b3ae4ba1c1edf833da26e2cca4fec852279696)), closes [#1835](https://github.com/nanobpm/nano-workforce/issues/1835)

## [0.324.0](https://github.com/nanobpm/nano-workforce/compare/v0.323.0...v0.324.0) (2026-12-21)

### Features

* **capacity:** ingest and display host memory pressure, worker RSS and swap history ([#1827](https://github.com/nanobpm/nano-workforce/issues/1827)) ([229584b](https://github.com/nanobpm/nano-workforce/commit/229584bb417e3c14bbc6304d26f006dee403376a)), closes [#1824](https://github.com/nanobpm/nano-workforce/issues/1824)
* **followups:** dispatched follow-ups join the parent run's epic ([#1828](https://github.com/nanobpm/nano-workforce/issues/1828)) ([a6886f7](https://github.com/nanobpm/nano-workforce/commit/a6886f74ade5fcd5c682469357b36fa3f9b046d5)), closes [#1409](https://github.com/nanobpm/nano-workforce/issues/1409)

## [0.323.0](https://github.com/nanobpm/nano-workforce/compare/v0.322.0...v0.323.0) (2026-12-21)

### Features

* **compute:** report sampled GiB-seconds and coverage by repository, command and test suite ([#1829](https://github.com/nanobpm/nano-workforce/issues/1829)) ([d92c81f](https://github.com/nanobpm/nano-workforce/commit/d92c81fca7975ae26b02ef508264030743901d2d)), closes [#601](https://github.com/nanobpm/nano-workforce/issues/601) [#1825](https://github.com/nanobpm/nano-workforce/issues/1825)

### Bug Fixes

* **sla:** measure every remaining agent SLA from job activation ([#1830](https://github.com/nanobpm/nano-workforce/issues/1830)) ([e79ea6d](https://github.com/nanobpm/nano-workforce/commit/e79ea6d07f7987d8c7fb6c45730dfa9339b214b1)), closes [#1159](https://github.com/nanobpm/nano-workforce/issues/1159) [#1161](https://github.com/nanobpm/nano-workforce/issues/1161)

## [0.322.0](https://github.com/nanobpm/nano-workforce/compare/v0.321.5...v0.322.0) (2026-12-21)

### Features

* claim issues on plan-fanout and delivery-graph agent steps ([#1792](https://github.com/nanobpm/nano-workforce/issues/1792)) ([d387a3c](https://github.com/nanobpm/nano-workforce/commit/d387a3c752bb1300d01e47b9de7e602b33f31138)), closes [#1668](https://github.com/nanobpm/nano-workforce/issues/1668)
* **follow-ups:** guard auto-dispatch with idempotency, repo-config and opt-in checks ([#1820](https://github.com/nanobpm/nano-workforce/issues/1820)) ([da04732](https://github.com/nanobpm/nano-workforce/commit/da047321bfb81c3a06a6625f26b2a0303354a491)), closes [#1308](https://github.com/nanobpm/nano-workforce/issues/1308)

### Bug Fixes

* **merge:** keep tracking recorded landings through read failures and surface retracted merges ([#1823](https://github.com/nanobpm/nano-workforce/issues/1823)) ([247495c](https://github.com/nanobpm/nano-workforce/commit/247495c20981998d6e7e8b4d090ec2f1683cf409)), closes [#1235](https://github.com/nanobpm/nano-workforce/issues/1235)
* **merge:** tighten pr.rebase-failure classification edge cases ([#1822](https://github.com/nanobpm/nano-workforce/issues/1822)) ([fc0e150](https://github.com/nanobpm/nano-workforce/commit/fc0e1502d00e312fb7a0a4707273a4252e84c293)), closes [#1733](https://github.com/nanobpm/nano-workforce/issues/1733)

### Performance Improvements

* **readiness:** back off the engine probe cadence to 5 min on not-ready polls ([#1808](https://github.com/nanobpm/nano-workforce/issues/1808)) ([#1811](https://github.com/nanobpm/nano-workforce/issues/1811)) ([3131367](https://github.com/nanobpm/nano-workforce/commit/31313673c86ee488a27ba928db75c1f5ade0d630)), closes [#428](https://github.com/nanobpm/nano-workforce/issues/428)

## [0.321.5](https://github.com/nanobpm/nano-workforce/compare/v0.321.4...v0.321.5) (2026-12-21)

### Bug Fixes

* **merge:** honour rate-limit deadline on uncertain enqueue deferrals and report the real queue state ([#1793](https://github.com/nanobpm/nano-workforce/issues/1793)) ([e896e94](https://github.com/nanobpm/nano-workforce/commit/e896e9421192f3d4cb6a7ba4dd4befb2003ae6cc)), closes [#1241](https://github.com/nanobpm/nano-workforce/issues/1241)

## [0.321.4](https://github.com/nanobpm/nano-workforce/compare/v0.321.3...v0.321.4) (2026-12-21)

### Bug Fixes

* **convergence:** harden handoff prose classification against markdown edge cases ([#1802](https://github.com/nanobpm/nano-workforce/issues/1802)) ([4f0779b](https://github.com/nanobpm/nano-workforce/commit/4f0779bd0b8bb2ec5458296ba92b16118c3dda8f)), closes [#1776](https://github.com/nanobpm/nano-workforce/issues/1776)
* **escalation:** dedupe split-parent escalations by parent within the SLA window ([#1796](https://github.com/nanobpm/nano-workforce/issues/1796)) ([be5a481](https://github.com/nanobpm/nano-workforce/commit/be5a4813630b4c55a4cd513281197ab7393527ba)), closes [#1784](https://github.com/nanobpm/nano-workforce/issues/1784)
* **follow-ups:** isolate each harvested reference so a missing one cannot abort its siblings ([#1810](https://github.com/nanobpm/nano-workforce/issues/1810)) ([b272d98](https://github.com/nanobpm/nano-workforce/commit/b272d9863b626dc9ce17c2811e0558b85e98001a)), closes [#1389](https://github.com/nanobpm/nano-workforce/issues/1389)
* **friction:** strip injected system-reminder notes before extracting signals ([#1819](https://github.com/nanobpm/nano-workforce/issues/1819)) ([6adbd27](https://github.com/nanobpm/nano-workforce/commit/6adbd27e075c13a37105a53a8a8be913d91f2bec)), closes [#1818](https://github.com/nanobpm/nano-workforce/issues/1818)
* **scope:** bind scope-ruling approvals to the PR and decision, stop fingerprint collisions ([#1797](https://github.com/nanobpm/nano-workforce/issues/1797)) ([b11d6a3](https://github.com/nanobpm/nano-workforce/commit/b11d6a3da1d5f4231b053a9737409adc9dcd5c4d)), closes [#1786](https://github.com/nanobpm/nano-workforce/issues/1786)
* **ui:** wait label shows the earliest remaining probe's own timeout ([#1799](https://github.com/nanobpm/nano-workforce/issues/1799)) ([f854a23](https://github.com/nanobpm/nano-workforce/commit/f854a23bbbd7d51173d3617f0e4cd3dc60a8b25e)), closes [#1403](https://github.com/nanobpm/nano-workforce/issues/1403)

### Performance Improvements

* **claim:** batch closing-issue assignee reads in the PR claim check ([#1806](https://github.com/nanobpm/nano-workforce/issues/1806)) ([7fa2566](https://github.com/nanobpm/nano-workforce/commit/7fa256642bd3196728191cb7df115a160cb982ca)), closes [#1787](https://github.com/nanobpm/nano-workforce/issues/1787)
* **friction:** charge transport-measured response bytes in the paged read ([#1803](https://github.com/nanobpm/nano-workforce/issues/1803)) ([d256295](https://github.com/nanobpm/nano-workforce/commit/d2562957390d8bf21dcefb4f836cef7786ac6031)), closes [#1536](https://github.com/nanobpm/nano-workforce/issues/1536)

### Documentation

* **delivery-graph:** retire stale WASM callActivity rationale for inlined node bodies ([#1816](https://github.com/nanobpm/nano-workforce/issues/1816)) ([affd101](https://github.com/nanobpm/nano-workforce/commit/affd101fdc58428cf9a051c9f90b2c0e6a5d6e01)), closes [#1812](https://github.com/nanobpm/nano-workforce/issues/1812) [#1813](https://github.com/nanobpm/nano-workforce/issues/1813) [#1814](https://github.com/nanobpm/nano-workforce/issues/1814) [#1815](https://github.com/nanobpm/nano-workforce/issues/1815)

## [0.321.3](https://github.com/nanobpm/nano-workforce/compare/v0.321.2...v0.321.3) (2026-12-21)

### Bug Fixes

* **repo-lock:** hand a converge-feeding step's hold off to the enrolled PR ([#1788](https://github.com/nanobpm/nano-workforce/issues/1788)) ([d976b8e](https://github.com/nanobpm/nano-workforce/commit/d976b8e3c10a5979bdf44b604ef4495f93bbef68)), closes [#1372](https://github.com/nanobpm/nano-workforce/issues/1372)

## [0.321.2](https://github.com/nanobpm/nano-workforce/compare/v0.321.1...v0.321.2) (2026-12-21)

### Bug Fixes

* **ownership:** settle split parents after a partial merge ([#1768](https://github.com/nanobpm/nano-workforce/issues/1768)) ([d00b403](https://github.com/nanobpm/nano-workforce/commit/d00b4037ffe891a7c386c9b281a3e7c2df2a9cad)), closes [#1765](https://github.com/nanobpm/nano-workforce/issues/1765)
* **scope:** route agent closing-scope questions through the canonical operator ruling gate ([#1779](https://github.com/nanobpm/nano-workforce/issues/1779)) ([9457010](https://github.com/nanobpm/nano-workforce/commit/9457010aff5cea0256ac779a22e416be028efd1b)), closes [#1704](https://github.com/nanobpm/nano-workforce/issues/1704)

## [0.321.1](https://github.com/nanobpm/nano-workforce/compare/v0.321.0...v0.321.1) (2026-12-21)

### Bug Fixes

* **merge:** name the PR URL in the landing-timeout escalation; test slow-queue and dequeue paths ([#1790](https://github.com/nanobpm/nano-workforce/issues/1790)) ([c1edca7](https://github.com/nanobpm/nano-workforce/commit/c1edca7a60f6b48d69313dd7983258b174c69bb1)), closes [#1230](https://github.com/nanobpm/nano-workforce/issues/1230)

## [0.321.0](https://github.com/nanobpm/nano-workforce/compare/v0.320.2...v0.321.0) (2026-12-21)

### Features

* **claim:** update PR assignment claim at the convergence entry and orphan-PR sweep ([#1778](https://github.com/nanobpm/nano-workforce/issues/1778)) ([dd7f726](https://github.com/nanobpm/nano-workforce/commit/dd7f726eec4fab1a180a8862af53f4a4bb857fd1)), closes [#1667](https://github.com/nanobpm/nano-workforce/issues/1667)

### Bug Fixes

* **merge:** never reopen a PR that a human closed ([#1780](https://github.com/nanobpm/nano-workforce/issues/1780)) ([e3b0b6b](https://github.com/nanobpm/nano-workforce/commit/e3b0b6bd7ec26dc94ef1b5350aa1b07d758f5dda)), closes [#1346](https://github.com/nanobpm/nano-workforce/issues/1346)

## [0.320.2](https://github.com/nanobpm/nano-workforce/compare/v0.320.1...v0.320.2) (2026-12-21)

### Performance Improvements

* **locks:** index repo_locks so polling and cleanup skip retained tombstones ([#1783](https://github.com/nanobpm/nano-workforce/issues/1783)) ([6e051cd](https://github.com/nanobpm/nano-workforce/commit/6e051cd8744fbd39ab6955930530cd8f40aa0676)), closes [#1394](https://github.com/nanobpm/nano-workforce/issues/1394)

## [0.320.1](https://github.com/nanobpm/nano-workforce/compare/v0.320.0...v0.320.1) (2026-12-20)

### Bug Fixes

* **repo-lock:** harden the repo lock reconciler (follow-ups from PR 1331) ([#1613](https://github.com/nanobpm/nano-workforce/issues/1613)) ([06f0585](https://github.com/nanobpm/nano-workforce/commit/06f0585001735aef7883c3ac9ce8cdfb69094830)), closes [#1366](https://github.com/nanobpm/nano-workforce/issues/1366) [#1349](https://github.com/nanobpm/nano-workforce/issues/1349) [#1366](https://github.com/nanobpm/nano-workforce/issues/1366)

## [0.320.0](https://github.com/nanobpm/nano-workforce/compare/v0.319.0...v0.320.0) (2026-12-20)

### Features

* **feature:** batch feature start and coalesce replayed start requests ([#1772](https://github.com/nanobpm/nano-workforce/issues/1772)) ([fe77e46](https://github.com/nanobpm/nano-workforce/commit/fe77e46efe8c4de25c8dd56ce7dccf8c2620bd8c)), closes [#1731](https://github.com/nanobpm/nano-workforce/issues/1731)
* **merge-loop:** auto-retarget and rebase a PR whose base already landed ([#1752](https://github.com/nanobpm/nano-workforce/issues/1752)) ([28fdcee](https://github.com/nanobpm/nano-workforce/commit/28fdceed8d90ea4e535ae7fec3721eead5a1a67f)), closes [#899](https://github.com/nanobpm/nano-workforce/issues/899)
* **spec:** x-cli table columns on list operations for d8ctl ([#1775](https://github.com/nanobpm/nano-workforce/issues/1775)) ([a9d8364](https://github.com/nanobpm/nano-workforce/commit/a9d8364b591c3328ed5577f5b6632f47ffe4d383)), closes [#1062](https://github.com/nanobpm/nano-workforce/issues/1062)

### Bug Fixes

* **convergence:** harden threadRouting heuristics (handoffs, disputes, dedupe key) ([#1758](https://github.com/nanobpm/nano-workforce/issues/1758)) ([b787d89](https://github.com/nanobpm/nano-workforce/commit/b787d89d3bfb005f1fd15ece293b3e1546ed52ed)), closes [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749) [#1749](https://github.com/nanobpm/nano-workforce/issues/1749)
* **convergence:** reconcile max-round escalations with live progress before claim ([#1741](https://github.com/nanobpm/nano-workforce/issues/1741)) ([2cf0a1a](https://github.com/nanobpm/nano-workforce/commit/2cf0a1a91169674aa9b86ae4b6256c6cb94b914f)), closes [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702) [#1702](https://github.com/nanobpm/nano-workforce/issues/1702)

### Performance Improvements

* **issue-claims:** bound per-pass work and back off on unreadable issue state ([#1774](https://github.com/nanobpm/nano-workforce/issues/1774)) ([c703618](https://github.com/nanobpm/nano-workforce/commit/c703618c0846fe5ef986e1c0adb1edd7e1a0c307)), closes [#1696](https://github.com/nanobpm/nano-workforce/issues/1696) [#1696](https://github.com/nanobpm/nano-workforce/issues/1696)

## [0.319.0](https://github.com/nanobpm/nano-workforce/compare/v0.318.0...v0.319.0) (2026-12-20)

### Features

* **readiness:** show the remaining time on a feature's readiness wait ([#1771](https://github.com/nanobpm/nano-workforce/issues/1771)) ([6dd45fb](https://github.com/nanobpm/nano-workforce/commit/6dd45fbafbf8b7e0cd87858d8b727005fa95019a)), closes [#1386](https://github.com/nanobpm/nano-workforce/issues/1386)

## [0.318.0](https://github.com/nanobpm/nano-workforce/compare/v0.317.1...v0.318.0) (2026-12-20)

### Features

* **plan-fanout:** route a same-wave sibling prerequisite to replanning instead of parking ([#1753](https://github.com/nanobpm/nano-workforce/issues/1753)) ([43ace84](https://github.com/nanobpm/nano-workforce/commit/43ace84c2666b4f5bf1e2ba5cedd8e37a6256957)), closes [#1419](https://github.com/nanobpm/nano-workforce/issues/1419)
* **readiness:** re-escalate an acknowledged preflight on upstream closure and keep its verification cadence ([#1750](https://github.com/nanobpm/nano-workforce/issues/1750)) ([4c38c01](https://github.com/nanobpm/nano-workforce/commit/4c38c01b063f1774466bd027a8f4967742b5eaf7)), closes [#1376](https://github.com/nanobpm/nano-workforce/issues/1376)

### Bug Fixes

* **assessment:** require a full expectedHead sha and compare heads exactly ([#1762](https://github.com/nanobpm/nano-workforce/issues/1762)) ([df3b81e](https://github.com/nanobpm/nano-workforce/commit/df3b81e0105794045dfd972a0f1bfb95841d934e)), closes [#1725](https://github.com/nanobpm/nano-workforce/issues/1725)
* **compute:** validate [[ ]] conditional term grammar in the command classifier ([#1756](https://github.com/nanobpm/nano-workforce/issues/1756)) ([9ac6c5d](https://github.com/nanobpm/nano-workforce/commit/9ac6c5da10c819b43c8724fde9dcc409794f3e5c)), closes [#1735](https://github.com/nanobpm/nano-workforce/issues/1735)
* **issue-claim:** settle lost claims, keep pre-write holders, release only the claiming login ([#1767](https://github.com/nanobpm/nano-workforce/issues/1767)) ([6d3963f](https://github.com/nanobpm/nano-workforce/commit/6d3963f2f4f9b3558db5eddc8dbb962aaf5492fa)), closes [#1687](https://github.com/nanobpm/nano-workforce/issues/1687)
* **merge:** retry a timed-out draft-state re-read before escalating ([#1744](https://github.com/nanobpm/nano-workforce/issues/1744)) ([68f2c4a](https://github.com/nanobpm/nano-workforce/commit/68f2c4af9ff66412ad2f9fae77f2d178612966e1)), closes [#1743](https://github.com/nanobpm/nano-workforce/issues/1743)

### Performance Improvements

* **feature:** fail fast on an invalid base branch before awaiting the issue read ([#1757](https://github.com/nanobpm/nano-workforce/issues/1757)) ([5b886c0](https://github.com/nanobpm/nano-workforce/commit/5b886c02c752afef6a14be2ef38b8fda8ae5f904)), closes [#1736](https://github.com/nanobpm/nano-workforce/issues/1736)

### Documentation

* URL-encode the subject in the steward eligibility example ([#1755](https://github.com/nanobpm/nano-workforce/issues/1755)) ([879db3c](https://github.com/nanobpm/nano-workforce/commit/879db3c1a79d344a531f4e86e0b405d6e665ad91)), closes [#1722](https://github.com/nanobpm/nano-workforce/issues/1722)

## [0.317.1](https://github.com/nanobpm/nano-workforce/compare/v0.317.0...v0.317.1) (2026-12-20)

### Bug Fixes

* **plan-fanout:** escalate a stalled capability preflight when onTimeout = escalate ([#1739](https://github.com/nanobpm/nano-workforce/issues/1739)) ([bb9cac1](https://github.com/nanobpm/nano-workforce/commit/bb9cac10996e885b7c83b939f3dfe8b24ec7de9f)), closes [#1147](https://github.com/nanobpm/nano-workforce/issues/1147) [#1303](https://github.com/nanobpm/nano-workforce/issues/1303)

## [0.317.0](https://github.com/nanobpm/nano-workforce/compare/v0.316.0...v0.317.0) (2026-12-20)

### Features

* **convergence:** route routine unresolved review threads to bounded remediation ([#1742](https://github.com/nanobpm/nano-workforce/issues/1742)) ([98cef71](https://github.com/nanobpm/nano-workforce/commit/98cef71e387a4902b7fb03c284eb969cbbe33306)), closes [#1701](https://github.com/nanobpm/nano-workforce/issues/1701)

### Bug Fixes

* **merge-loop:** skip the dependency wait when no dependency is pending ([#1745](https://github.com/nanobpm/nano-workforce/issues/1745)) ([f07b8bc](https://github.com/nanobpm/nano-workforce/commit/f07b8bc4573ce7c63824bca3d35bed6ce90bc7d2)), closes [#1367](https://github.com/nanobpm/nano-workforce/issues/1367)
* **readiness:** proceed automatically when the gate goes green while escalated ([#1740](https://github.com/nanobpm/nano-workforce/issues/1740)) ([df5c967](https://github.com/nanobpm/nano-workforce/commit/df5c967821f31cfbbf7d4f29a60d0d50086b28e9)), closes [#1431](https://github.com/nanobpm/nano-workforce/issues/1431)
* **release:** canonicalise deferred follow-up filed_at to one clock source ([#1747](https://github.com/nanobpm/nano-workforce/issues/1747)) ([e5149a9](https://github.com/nanobpm/nano-workforce/commit/e5149a929fb694d205432bf31490d114e3177583)), closes [#1408](https://github.com/nanobpm/nano-workforce/issues/1408)

## [0.316.0](https://github.com/nanobpm/nano-workforce/compare/v0.315.0...v0.316.0) (2026-12-20)

### Features

* **release:** track deferred-from-review follow-ups and gate releases on them ([#1380](https://github.com/nanobpm/nano-workforce/issues/1380)) ([aaa9d5a](https://github.com/nanobpm/nano-workforce/commit/aaa9d5aeb3c023687a57ee4b758b6cfb29c3907b)), closes [#1359](https://github.com/nanobpm/nano-workforce/issues/1359) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468) [#857](https://github.com/nanobpm/nano-workforce/issues/857) [#1359](https://github.com/nanobpm/nano-workforce/issues/1359)

## [0.315.0](https://github.com/nanobpm/nano-workforce/compare/v0.314.0...v0.315.0) (2026-12-20)

### Features

* **velocity:** test economics by repository, suite and verification scope ([#1738](https://github.com/nanobpm/nano-workforce/issues/1738)) ([96e010a](https://github.com/nanobpm/nano-workforce/commit/96e010a41783b108aa9360d5e46008ecee3027b7)), closes [#1707](https://github.com/nanobpm/nano-workforce/issues/1707)

## [0.314.0](https://github.com/nanobpm/nano-workforce/compare/v0.313.1...v0.314.0) (2026-12-20)

### Features

* **steward:** support repository-scoped PR enrolment and explain per-task eligibility ([#1708](https://github.com/nanobpm/nano-workforce/issues/1708)) ([54b321c](https://github.com/nanobpm/nano-workforce/commit/54b321c733eb2bc39fc7ca4e501a369172729bf6)), closes [#1703](https://github.com/nanobpm/nano-workforce/issues/1703)

### Bug Fixes

* **merge-loop:** keep the merge worker's blocked question on escalation ([#1737](https://github.com/nanobpm/nano-workforce/issues/1737)) ([44d454d](https://github.com/nanobpm/nano-workforce/commit/44d454d0be6fef6de61f6b0d51a3b7020f372d40)), closes [#898](https://github.com/nanobpm/nano-workforce/issues/898)

## [0.313.1](https://github.com/nanobpm/nano-workforce/compare/v0.313.0...v0.313.1) (2026-12-20)

### Bug Fixes

* **workers:** bound worker read retry by the job lock and count lock overruns ([#1728](https://github.com/nanobpm/nano-workforce/issues/1728)) ([4c2b49e](https://github.com/nanobpm/nano-workforce/commit/4c2b49e2a8ed191b5158f12fb1e2a761a2d75070)), closes [#1724](https://github.com/nanobpm/nano-workforce/issues/1724)

## [0.313.0](https://github.com/nanobpm/nano-workforce/compare/v0.312.0...v0.313.0) (2026-12-20)

### Features

* **compute:** distinguish wrapped test invocations from mixed shell workloads ([#1730](https://github.com/nanobpm/nano-workforce/issues/1730)) ([64cbd57](https://github.com/nanobpm/nano-workforce/commit/64cbd57c5d8c5c66b73b6e5a01f64d902136d92e)), closes [#1706](https://github.com/nanobpm/nano-workforce/issues/1706)
* **convergence:** make assessment acceptance one idempotent operation across merge and convergence ([#1714](https://github.com/nanobpm/nano-workforce/issues/1714)) ([88ea509](https://github.com/nanobpm/nano-workforce/commit/88ea50933e10ec89bf0c51b5092f5b2975a490ce)), closes [#1699](https://github.com/nanobpm/nano-workforce/issues/1699)
* **feature-run:** park a follow-up behind its unmerged parent PR and resume it on merge ([#1392](https://github.com/nanobpm/nano-workforce/issues/1392)) ([6a74ac5](https://github.com/nanobpm/nano-workforce/commit/6a74ac52db83ffd0a4b73a72ff39a8a0db366fb6)), closes [#1384](https://github.com/nanobpm/nano-workforce/issues/1384) [#1384](https://github.com/nanobpm/nano-workforce/issues/1384) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468) [#1633](https://github.com/nanobpm/nano-workforce/issues/1633)
* **graph:** teach agents to plan and stage one DAG; add an offline authoring eval ([#1712](https://github.com/nanobpm/nano-workforce/issues/1712)) ([bba96ed](https://github.com/nanobpm/nano-workforce/commit/bba96ed24448fc463d27ee1a4efbab384888482c)), closes [#1583](https://github.com/nanobpm/nano-workforce/issues/1583) [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)
* **ui:** show the running nwf version linked to its release in the top bar ([#1720](https://github.com/nanobpm/nano-workforce/issues/1720)) ([696217e](https://github.com/nanobpm/nano-workforce/commit/696217ef374ac985c90aede0ee537e260819fa26)), closes [#1719](https://github.com/nanobpm/nano-workforce/issues/1719)

### Bug Fixes

* **convergence:** correlate readiness-ready per wait, not per PR ([#1593](https://github.com/nanobpm/nano-workforce/issues/1593)) ([488ab26](https://github.com/nanobpm/nano-workforce/commit/488ab26579b8707d927154b87bcab5e1761f2773)), closes [#1407](https://github.com/nanobpm/nano-workforce/issues/1407)
* **mark-merged:** retry an unreadable GitHub merge read instead of raising a no-retry incident ([#1715](https://github.com/nanobpm/nano-workforce/issues/1715)) ([63dda03](https://github.com/nanobpm/nano-workforce/commit/63dda0342fce6d8a989847287efc680ccb6ce61d)), closes [#1713](https://github.com/nanobpm/nano-workforce/issues/1713)
* **merge:** classify rebase failures and stop retrying unchanged unrecoverable failures ([#1710](https://github.com/nanobpm/nano-workforce/issues/1710)) ([1809827](https://github.com/nanobpm/nano-workforce/commit/1809827f9a7dae0c5e86a5510dbda5077f0c025b)), closes [#1700](https://github.com/nanobpm/nano-workforce/issues/1700)
* **merge:** read merge-group failure evidence from check-run annotations ([#1718](https://github.com/nanobpm/nano-workforce/issues/1718)) ([db7d88e](https://github.com/nanobpm/nano-workforce/commit/db7d88ede6e8df846424860b179372cb83bcc316))
* **pipeline:** sample capacity and pipeline independently of slow reconciliation ([#1721](https://github.com/nanobpm/nano-workforce/issues/1721)) ([7518fe4](https://github.com/nanobpm/nano-workforce/commit/7518fe41e1e0f38060631e0f0b165ffcee78572c)), closes [#1717](https://github.com/nanobpm/nano-workforce/issues/1717)

### Performance Improvements

* **feature:** read the issue once outside the repo lock and log per-phase start timings ([#1732](https://github.com/nanobpm/nano-workforce/issues/1732)) ([d417b76](https://github.com/nanobpm/nano-workforce/commit/d417b76709bdcf7278096a797e5110612416e582)), closes [#1723](https://github.com/nanobpm/nano-workforce/issues/1723)

## [0.312.0](https://github.com/nanobpm/nano-workforce/compare/v0.311.1...v0.312.0) (2026-12-20)

### Features

* **compute:** resolve repository ownership for PR convergence and delivery commands in usage reports ([#1716](https://github.com/nanobpm/nano-workforce/issues/1716)) ([c130205](https://github.com/nanobpm/nano-workforce/commit/c130205f3e6895aa618bf940f823d1bdd12e8e53)), closes [#1705](https://github.com/nanobpm/nano-workforce/issues/1705)

## [0.311.1](https://github.com/nanobpm/nano-workforce/compare/v0.311.0...v0.311.1) (2026-12-20)

### Bug Fixes

* **merge:** retry transient failures when resolving dispositioned review threads ([#1709](https://github.com/nanobpm/nano-workforce/issues/1709)) ([87265e5](https://github.com/nanobpm/nano-workforce/commit/87265e56fafea42bfc36cb7114957673a6f922b6)), closes [#1661](https://github.com/nanobpm/nano-workforce/issues/1661)

## [0.311.0](https://github.com/nanobpm/nano-workforce/compare/v0.310.0...v0.311.0) (2026-12-20)

### Features

* **compute:** compare guidance cohorts on cost per successful delivery and quality ([#1685](https://github.com/nanobpm/nano-workforce/issues/1685)) ([31705d8](https://github.com/nanobpm/nano-workforce/commit/31705d815f4980a34c73f599b9d03ac5ab4a5fb5)), closes [#1563](https://github.com/nanobpm/nano-workforce/issues/1563)

### Bug Fixes

* **merge:** never leave a PR closed after a failed fresh-head-run reopen ([#1673](https://github.com/nanobpm/nano-workforce/issues/1673)) ([5edb7f0](https://github.com/nanobpm/nano-workforce/commit/5edb7f06d86771bd07a5984a96b96c4fc9d6fb57)), closes [#1257](https://github.com/nanobpm/nano-workforce/issues/1257)

## [0.310.0](https://github.com/nanobpm/nano-workforce/compare/v0.309.0...v0.310.0) (2026-12-20)

### Features

* **graph:** expose graph plan and intent staging via OpenAPI and CLI ([#1697](https://github.com/nanobpm/nano-workforce/issues/1697)) ([f6878bd](https://github.com/nanobpm/nano-workforce/commit/f6878bd248e9eda4c6394e678a733dc5fab9e6e2)), closes [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)

## [0.309.0](https://github.com/nanobpm/nano-workforce/compare/v0.308.0...v0.309.0) (2026-12-20)

### Features

* **claim:** issue assignment as a cross-instance claim for feature runs ([#1669](https://github.com/nanobpm/nano-workforce/issues/1669)) ([380c44d](https://github.com/nanobpm/nano-workforce/commit/380c44db70419914692424187226fae651991195)), closes [#1349](https://github.com/nanobpm/nano-workforce/issues/1349) [#1667](https://github.com/nanobpm/nano-workforce/issues/1667) [#1668](https://github.com/nanobpm/nano-workforce/issues/1668) [#1520](https://github.com/nanobpm/nano-workforce/issues/1520)

## [0.308.0](https://github.com/nanobpm/nano-workforce/compare/v0.307.0...v0.308.0) (2026-12-20)

### Features

* **intent:** project compact agent-readable plans and source diagnostics ([#1694](https://github.com/nanobpm/nano-workforce/issues/1694)) ([31ebf4b](https://github.com/nanobpm/nano-workforce/commit/31ebf4ba86b2137275720df2621d7a90e1e64997)), closes [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)

## [0.307.0](https://github.com/nanobpm/nano-workforce/compare/v0.306.0...v0.307.0) (2026-12-20)

### Features

* **velocity:** show live pipeline pressure and 90-day stage history ([#1654](https://github.com/nanobpm/nano-workforce/issues/1654)) ([5265ae0](https://github.com/nanobpm/nano-workforce/commit/5265ae0e98c016bb2ff4e153ce1732848eea9057))

## [0.306.0](https://github.com/nanobpm/nano-workforce/compare/v0.305.1...v0.306.0) (2026-12-20)

### Features

* **intent:** lower normalized issue intent and preview through the BPMN compiler ([#1686](https://github.com/nanobpm/nano-workforce/issues/1686)) ([40db3d7](https://github.com/nanobpm/nano-workforce/commit/40db3d7229f17ae457112aef4236685d1ecfee87)), closes [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)

### Bug Fixes

* **closer-look:** grant assessor acceptance only once follow-up and comment are finalized ([#1691](https://github.com/nanobpm/nano-workforce/issues/1691)) ([c51e173](https://github.com/nanobpm/nano-workforce/commit/c51e173001ef4f021c9d3586e3a57b009c5ba30d)), closes [#1524](https://github.com/nanobpm/nano-workforce/issues/1524)
* **friction:** compare-and-set fix checks on a fix revision ([#1690](https://github.com/nanobpm/nano-workforce/issues/1690)) ([e7dd6e5](https://github.com/nanobpm/nano-workforce/commit/e7dd6e59842eadf694122038087058986b612e58)), closes [#1604](https://github.com/nanobpm/nano-workforce/issues/1604)
* **steward:** give the escalation-steward job a gh repo scope ([#1665](https://github.com/nanobpm/nano-workforce/issues/1665)) ([8c55075](https://github.com/nanobpm/nano-workforce/commit/8c550758811d5a0c3b443f1bb82f766b52c4d212)), closes [#1660](https://github.com/nanobpm/nano-workforce/issues/1660)

### Code Refactoring

* **service:** split app/service.ts into per-pass modules ([#1671](https://github.com/nanobpm/nano-workforce/issues/1671)) ([61a9377](https://github.com/nanobpm/nano-workforce/commit/61a93777384764ed80560df76568d8c0b1576a1d)), closes [#1473](https://github.com/nanobpm/nano-workforce/issues/1473) [#1594](https://github.com/nanobpm/nano-workforce/issues/1594) [#1506](https://github.com/nanobpm/nano-workforce/issues/1506)

## [0.305.1](https://github.com/nanobpm/nano-workforce/compare/v0.305.0...v0.305.1) (2026-12-20)

### Bug Fixes

* **friction:** re-check fix records before each recurrence write ([#1684](https://github.com/nanobpm/nano-workforce/issues/1684)) ([6b9c768](https://github.com/nanobpm/nano-workforce/commit/6b9c768e78eb62cce1545df7ff307761de7133b6)), closes [#1607](https://github.com/nanobpm/nano-workforce/issues/1607)
* **steward:** screen the full head review before authorizing a closer-look action ([#1570](https://github.com/nanobpm/nano-workforce/issues/1570)) ([eb87c99](https://github.com/nanobpm/nano-workforce/commit/eb87c992074cd00a0a1c3789c3caf53ab113f10f)), closes [#1523](https://github.com/nanobpm/nano-workforce/issues/1523)

## [0.305.0](https://github.com/nanobpm/nano-workforce/compare/v0.304.0...v0.305.0) (2026-12-20)

### Features

* **intent:** validate and normalize explicit issue dependencies ([#1676](https://github.com/nanobpm/nano-workforce/issues/1676)) ([9f75d06](https://github.com/nanobpm/nano-workforce/commit/9f75d060c2a4f75a8cf83308a49585c53abda0f0)), closes [#1578](https://github.com/nanobpm/nano-workforce/issues/1578) [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)

### Code Refactoring

* **graph:** extract the shared issue-to-merge lifecycle from sequenceIssues ([#1664](https://github.com/nanobpm/nano-workforce/issues/1664)) ([b893864](https://github.com/nanobpm/nano-workforce/commit/b893864abbc328f5e2a87112fd277bab862448b6)), closes [#1577](https://github.com/nanobpm/nano-workforce/issues/1577) [#1576](https://github.com/nanobpm/nano-workforce/issues/1576)
* share one merge-tree conflict-path parser ([#1683](https://github.com/nanobpm/nano-workforce/issues/1683)) ([f4c9172](https://github.com/nanobpm/nano-workforce/commit/f4c91729b78730daa6a816ecb09f5f06129facb7)), closes [#1542](https://github.com/nanobpm/nano-workforce/issues/1542)

## [0.304.0](https://github.com/nanobpm/nano-workforce/compare/v0.303.0...v0.304.0) (2026-12-20)

### Features

* **insights:** track conflict hot-spot files and file split issues for them ([#1506](https://github.com/nanobpm/nano-workforce/issues/1506)) ([04de6c5](https://github.com/nanobpm/nano-workforce/commit/04de6c55e71ade89d6c95dac7ab2d6f79e987e85)), closes [#1498](https://github.com/nanobpm/nano-workforce/issues/1498)
* **steward:** auto-acknowledge readiness escalations whose blockers have cleared ([#1642](https://github.com/nanobpm/nano-workforce/issues/1642)) ([231da9b](https://github.com/nanobpm/nano-workforce/commit/231da9b7fd5466c9b960e08dc6f76431f42f1fe6)), closes [#1637](https://github.com/nanobpm/nano-workforce/issues/1637)

### Bug Fixes

* **friction:** resume analysis of sweeps left collected by an analyst timeout ([#1647](https://github.com/nanobpm/nano-workforce/issues/1647)) ([74361e5](https://github.com/nanobpm/nano-workforce/commit/74361e5f96b3441e1f7eceef15b1b0edbe4ed963)), closes [#1623](https://github.com/nanobpm/nano-workforce/issues/1623)

### Documentation

* **contracts:** register the ConflictStrategy policy type ([#1656](https://github.com/nanobpm/nano-workforce/issues/1656)) ([25d3e84](https://github.com/nanobpm/nano-workforce/commit/25d3e84c94f0e6c47c962ab7ac1c6d8a2b02a498)), closes [#1626](https://github.com/nanobpm/nano-workforce/issues/1626) [#1626](https://github.com/nanobpm/nano-workforce/issues/1626)

## [0.303.0](https://github.com/nanobpm/nano-workforce/compare/v0.302.0...v0.303.0) (2026-12-20)

### Features

* **compute:** offer opt-in activation guidance without weakening verification ([#1675](https://github.com/nanobpm/nano-workforce/issues/1675)) ([dbc71ce](https://github.com/nanobpm/nano-workforce/commit/dbc71ce7c54cd5af5e582d66c9b76d75ba85ef9c)), closes [#1562](https://github.com/nanobpm/nano-workforce/issues/1562)

### Bug Fixes

* **github:** retry transient GitHub read failures in every service worker ([#1662](https://github.com/nanobpm/nano-workforce/issues/1662)) ([19b7f45](https://github.com/nanobpm/nano-workforce/commit/19b7f45252b464bc6f8f4393fbf4de1dd3de59c4)), closes [#1633](https://github.com/nanobpm/nano-workforce/issues/1633)
* mark a superseded run's human-hold round when its escalation is rejected ([#1659](https://github.com/nanobpm/nano-workforce/issues/1659)) ([3f74f0a](https://github.com/nanobpm/nano-workforce/commit/3f74f0a97509eca4489f8ed2a1c10e4666d76ecd)), closes [#1564](https://github.com/nanobpm/nano-workforce/issues/1564)
* **readiness:** never let an acknowledgement shorten a longer preflight timeout ([#1663](https://github.com/nanobpm/nano-workforce/issues/1663)) ([7ff818a](https://github.com/nanobpm/nano-workforce/commit/7ff818a4e5999ed4be91de7df86c9c9ebd26b06f)), closes [#1393](https://github.com/nanobpm/nano-workforce/issues/1393)

### Performance Improvements

* **feature:** refuse in-flight starts without queueing on the repo lock ([#1672](https://github.com/nanobpm/nano-workforce/issues/1672)) ([e8c21a5](https://github.com/nanobpm/nano-workforce/commit/e8c21a5724ee01cc924b6f106ba548ee890dc3c0)), closes [#1666](https://github.com/nanobpm/nano-workforce/issues/1666)

## [0.302.0](https://github.com/nanobpm/nano-workforce/compare/v0.301.0...v0.302.0) (2026-12-20)

### Features

* **compute:** derive repository command cost profiles for advisory guidance ([#1615](https://github.com/nanobpm/nano-workforce/issues/1615)) ([97c929e](https://github.com/nanobpm/nano-workforce/commit/97c929e029dd4189f55599a7a7c17a9e0f4bb12b)), closes [#1561](https://github.com/nanobpm/nano-workforce/issues/1561)
* **steward:** add the operator's known escalation patterns to the steward prompt ([#1639](https://github.com/nanobpm/nano-workforce/issues/1639)) ([41037f7](https://github.com/nanobpm/nano-workforce/commit/41037f762dcfc9553025485f3ee002456da6298c)), closes [#1636](https://github.com/nanobpm/nano-workforce/issues/1636)

### Bug Fixes

* **ci-repair:** bound the default-branch lookup and treat omitted STALE checks as remediable ([#1645](https://github.com/nanobpm/nano-workforce/issues/1645)) ([d3174c0](https://github.com/nanobpm/nano-workforce/commit/d3174c0a2655a45e38e3750a0856252842e70489)), closes [#1423](https://github.com/nanobpm/nano-workforce/issues/1423)
* **fork-ci:** don't route a fork PR to fix-ci on stale ACTION_REQUIRED after approval ([#1657](https://github.com/nanobpm/nano-workforce/issues/1657)) ([f40b1a7](https://github.com/nanobpm/nano-workforce/commit/f40b1a79d4837a84346ac47b75077892ab0efdce)), closes [#1606](https://github.com/nanobpm/nano-workforce/issues/1606) [#1606](https://github.com/nanobpm/nano-workforce/issues/1606)
* **lineage:** settle cancelled and terminated runs instead of freezing their last stage ([#1634](https://github.com/nanobpm/nano-workforce/issues/1634)) ([f291025](https://github.com/nanobpm/nano-workforce/commit/f291025ffad31d5a89a620893bd6ca9d2c5e6352)), closes [#1632](https://github.com/nanobpm/nano-workforce/issues/1632)
* **merge:** resolve review threads the convergence loop already dispositioned ([#1631](https://github.com/nanobpm/nano-workforce/issues/1631)) ([00c72ad](https://github.com/nanobpm/nano-workforce/commit/00c72ada7e658d38fca81bb90f601f1f88697c6d)), closes [#1629](https://github.com/nanobpm/nano-workforce/issues/1629)
* **merge:** restore an app-created draft toggle across a head change ([#1652](https://github.com/nanobpm/nano-workforce/issues/1652)) ([36470fb](https://github.com/nanobpm/nano-workforce/commit/36470fbbefea9048fc62d1a0648fbd0bd546246a)), closes [#1594](https://github.com/nanobpm/nano-workforce/issues/1594)
* **poller:** bound readiness preflight blocker lookups with a per-pass time budget ([#1644](https://github.com/nanobpm/nano-workforce/issues/1644)) ([80e146c](https://github.com/nanobpm/nano-workforce/commit/80e146c6d54499afc6931a05613d5a9e79030331)), closes [#1520](https://github.com/nanobpm/nano-workforce/issues/1520) [#1520](https://github.com/nanobpm/nano-workforce/issues/1520) [#1520](https://github.com/nanobpm/nano-workforce/issues/1520)
* **readiness:** compare numeric SemVer core components exactly in cmpVersion ([#1653](https://github.com/nanobpm/nano-workforce/issues/1653)) ([20f2ad4](https://github.com/nanobpm/nano-workforce/commit/20f2ad49fc141ed7273d042caad07d5c5adeb52b)), closes [#1617](https://github.com/nanobpm/nano-workforce/issues/1617)

### Performance Improvements

* index case-insensitive parent-history lookups in follow-up harvest ([#1658](https://github.com/nanobpm/nano-workforce/issues/1658)) ([51b0e91](https://github.com/nanobpm/nano-workforce/commit/51b0e913a6e5042b231008909a2d685596f9b7be)), closes [#1565](https://github.com/nanobpm/nano-workforce/issues/1565)
* **lock:** index feature_runs.pr_key for the covering-lock lookup ([#1651](https://github.com/nanobpm/nano-workforce/issues/1651)) ([fd970b5](https://github.com/nanobpm/nano-workforce/commit/fd970b5a368ab591f5ac45e8f3aedf989de9cfd3)), closes [#1595](https://github.com/nanobpm/nano-workforce/issues/1595)

### Documentation

* reconcile agent-guide repo-lock ownership and plan-level cover wording ([#1650](https://github.com/nanobpm/nano-workforce/issues/1650)) ([65eac09](https://github.com/nanobpm/nano-workforce/commit/65eac095b2ab10ef3002a18c132d7f740e3511ef)), closes [#1616](https://github.com/nanobpm/nano-workforce/issues/1616)

## [0.301.0](https://github.com/nanobpm/nano-workforce/compare/v0.300.1...v0.301.0) (2026-12-20)

### Features

* **steward:** pass the prior agent's result to the escalation steward ([#1638](https://github.com/nanobpm/nano-workforce/issues/1638)) ([b3ee693](https://github.com/nanobpm/nano-workforce/commit/b3ee69327ece9216eb59eb47456ef75701b94e47)), closes [#1635](https://github.com/nanobpm/nano-workforce/issues/1635)
* **velocity:** add Compute Usage alongside Capacity and GitHub quota ([#1614](https://github.com/nanobpm/nano-workforce/issues/1614)) ([efdb91b](https://github.com/nanobpm/nano-workforce/commit/efdb91b87f7a429f1fbb626d238e5fb10fa726f7)), closes [#1609](https://github.com/nanobpm/nano-workforce/issues/1609)

## [0.300.1](https://github.com/nanobpm/nano-workforce/compare/v0.300.0...v0.300.1) (2026-12-20)

### Bug Fixes

* **delivery-graph:** hold run running while engine still has active elements ([#1500](https://github.com/nanobpm/nano-workforce/issues/1500)) ([faa9c53](https://github.com/nanobpm/nano-workforce/commit/faa9c5365ec357b553ac03f6e7124e8dc9df2766)), closes [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494) [#1494](https://github.com/nanobpm/nano-workforce/issues/1494)
* **github:** retry transient GitHub network errors in ensure-base-branch ([#1630](https://github.com/nanobpm/nano-workforce/issues/1630)) ([640efac](https://github.com/nanobpm/nano-workforce/commit/640efacdeeb443664352c4ed478ad8ac9828cdeb)), closes [#1628](https://github.com/nanobpm/nano-workforce/issues/1628)

## [0.300.0](https://github.com/nanobpm/nano-workforce/compare/v0.299.0...v0.300.0) (2026-12-20)

### Features

* **merge-loop:** resolve base conflicts by merging, not rebasing, unless the repo requires linear history ([#1538](https://github.com/nanobpm/nano-workforce/issues/1538)) ([72b8f75](https://github.com/nanobpm/nano-workforce/commit/72b8f75303875619f60af9d0cd7566617ff32c3b)), closes [#1537](https://github.com/nanobpm/nano-workforce/issues/1537) [#1537](https://github.com/nanobpm/nano-workforce/issues/1537) [#1537](https://github.com/nanobpm/nano-workforce/issues/1537) [#1537](https://github.com/nanobpm/nano-workforce/issues/1537)

## [0.299.0](https://github.com/nanobpm/nano-workforce/compare/v0.298.1...v0.299.0) (2026-12-19)

### Features

* **compute:** attribute execution cost to deliveries and workflow stages ([#1609](https://github.com/nanobpm/nano-workforce/issues/1609)) ([aee9836](https://github.com/nanobpm/nano-workforce/commit/aee9836c9c7fba7681e66440ce28fd5c2b4c3e2f)), closes [#1558](https://github.com/nanobpm/nano-workforce/issues/1558)

### Bug Fixes

* **friction:** run the canonical fix check after failed-filing replay, before lease release ([#1622](https://github.com/nanobpm/nano-workforce/issues/1622)) ([65bacd2](https://github.com/nanobpm/nano-workforce/commit/65bacd2790cfc2db3fcb5d2cc64c6116013fd2d5)), closes [#1526](https://github.com/nanobpm/nano-workforce/issues/1526)

## [0.298.1](https://github.com/nanobpm/nano-workforce/compare/v0.298.0...v0.298.1) (2026-12-19)

### Performance Improvements

* **repo-lock:** scan tracking history once per poll pass per repo ([#1620](https://github.com/nanobpm/nano-workforce/issues/1620)) ([fb0cb4e](https://github.com/nanobpm/nano-workforce/commit/fb0cb4e6860efef97cace37ba41c632535050816)), closes [#1540](https://github.com/nanobpm/nano-workforce/issues/1540)

## [0.298.0](https://github.com/nanobpm/nano-workforce/compare/v0.297.1...v0.298.0) (2026-12-19)

### Features

* **lock:** nwf lock status/release and document the repo lock ([#1612](https://github.com/nanobpm/nano-workforce/issues/1612)) ([d3cf48a](https://github.com/nanobpm/nano-workforce/commit/d3cf48a7779c78898445d527601a9358396c1014)), closes [#1320](https://github.com/nanobpm/nano-workforce/issues/1320)

## [0.297.1](https://github.com/nanobpm/nano-workforce/compare/v0.297.0...v0.297.1) (2026-12-19)

### Bug Fixes

* **lock:** cover plan-owned slices under the plan's hold ([#1589](https://github.com/nanobpm/nano-workforce/issues/1589)) ([4c907f3](https://github.com/nanobpm/nano-workforce/commit/4c907f3b52931d46779bb15c7d8dc9fff7282b56)), closes [#1529](https://github.com/nanobpm/nano-workforce/issues/1529)

## [0.297.0](https://github.com/nanobpm/nano-workforce/compare/v0.296.0...v0.297.0) (2026-12-19)

### Features

* **readiness:** let released/capability gates opt in to prerelease tags ([#1568](https://github.com/nanobpm/nano-workforce/issues/1568)) ([c2c39c6](https://github.com/nanobpm/nano-workforce/commit/c2c39c6f9e4e2e6a5c89b1b5320207c150eb94bb)), closes [#1518](https://github.com/nanobpm/nano-workforce/issues/1518)

## [0.296.0](https://github.com/nanobpm/nano-workforce/compare/v0.295.0...v0.296.0) (2026-12-19)

### Features

* **compute:** expose summary, breakdown and collection health via OpenAPI and d8ctl ([#1608](https://github.com/nanobpm/nano-workforce/issues/1608)) ([2360128](https://github.com/nanobpm/nano-workforce/commit/23601284160a98771b03beec8afa11483a72a686)), closes [#1557](https://github.com/nanobpm/nano-workforce/issues/1557)

### Bug Fixes

* **merge:** route a red GitHub-required check on an UNSTABLE PR to fix-ci ([#1396](https://github.com/nanobpm/nano-workforce/issues/1396)) ([6d00e54](https://github.com/nanobpm/nano-workforce/commit/6d00e54617f4412bc5be10710484f477305c7da1)), closes [#901](https://github.com/nanobpm/nano-workforce/issues/901) [#901](https://github.com/nanobpm/nano-workforce/issues/901) [#901](https://github.com/nanobpm/nano-workforce/issues/901)

## [0.295.0](https://github.com/nanobpm/nano-workforce/compare/v0.294.0...v0.295.0) (2026-12-19)

### Features

* **lock:** repo-lock reconciler and legacy-holder re-evaluation in the poller ([#1331](https://github.com/nanobpm/nano-workforce/issues/1331)) ([a827390](https://github.com/nanobpm/nano-workforce/commit/a827390817fdd463f85d4fe22bed26f1a93a10e3))

## [0.294.0](https://github.com/nanobpm/nano-workforce/compare/v0.293.4...v0.294.0) (2026-12-19)

### Features

* **compute:** collect resource usage into a resumable, idempotent SQLite projection ([#1601](https://github.com/nanobpm/nano-workforce/issues/1601)) ([17036a0](https://github.com/nanobpm/nano-workforce/commit/17036a0631dd86bef83a0d60f7871eff69b06707)), closes [#1555](https://github.com/nanobpm/nano-workforce/issues/1555) [#1551](https://github.com/nanobpm/nano-workforce/issues/1551)
* converge cross-repo (fork) PRs ([#1539](https://github.com/nanobpm/nano-workforce/issues/1539)) ([ab007c6](https://github.com/nanobpm/nano-workforce/commit/ab007c64a10bd15c75d8dda310bc851f231121c8)), closes [#1441](https://github.com/nanobpm/nano-workforce/issues/1441)
* **friction:** real signal times, outage windows and mechanical fix checks ([#1383](https://github.com/nanobpm/nano-workforce/issues/1383)) ([58b6158](https://github.com/nanobpm/nano-workforce/commit/58b6158c71852d343ce2958359bea8ed1625655b)), closes [#1382](https://github.com/nanobpm/nano-workforce/issues/1382) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468)

## [0.293.4](https://github.com/nanobpm/nano-workforce/compare/v0.293.3...v0.293.4) (2026-12-19)

### Bug Fixes

* **readiness:** name the real blocker in readiness escalations and stop hourly re-escalation on acknowledge ([#1365](https://github.com/nanobpm/nano-workforce/issues/1365)) ([cd61572](https://github.com/nanobpm/nano-workforce/commit/cd61572ced0a26ca1488197aee162cb15f366a0c)), closes [#1350](https://github.com/nanobpm/nano-workforce/issues/1350) [repo#N](https://github.com/nanobpm/repo/issues/N)

## [0.293.3](https://github.com/nanobpm/nano-workforce/compare/v0.293.2...v0.293.3) (2026-12-19)

### Bug Fixes

* **convergence:** rebuild repository settings every round and escalate no-workspace rounds as infrastructure ([#1596](https://github.com/nanobpm/nano-workforce/issues/1596)) ([e7adcfd](https://github.com/nanobpm/nano-workforce/commit/e7adcfd0eef12dc9726a1bfe29a1adf0ec264563)), closes [#1548](https://github.com/nanobpm/nano-workforce/issues/1548) [#1045](https://github.com/nanobpm/nano-workforce/issues/1045) [#1548](https://github.com/nanobpm/nano-workforce/issues/1548) [#1548](https://github.com/nanobpm/nano-workforce/issues/1548)

## [0.293.2](https://github.com/nanobpm/nano-workforce/compare/v0.293.1...v0.293.2) (2026-12-19)

### Bug Fixes

* **ui:** show sampling gaps on a continuous hourly axis and attribute quota per snapshot ([#1549](https://github.com/nanobpm/nano-workforce/issues/1549)) ([7a8cce5](https://github.com/nanobpm/nano-workforce/commit/7a8cce5c455b68f6c55a2aa9f39f39a8732ed704)), closes [#1377](https://github.com/nanobpm/nano-workforce/issues/1377) [#1410](https://github.com/nanobpm/nano-workforce/issues/1410)

## [0.293.1](https://github.com/nanobpm/nano-workforce/compare/v0.293.0...v0.293.1) (2026-12-19)

### Code Refactoring

* **agentic:** share bounded Agent History reads across friction and compute ([#1575](https://github.com/nanobpm/nano-workforce/issues/1575)) ([34477b3](https://github.com/nanobpm/nano-workforce/commit/34477b3c00671496563ddd0e91d9716613021b1b)), closes [#1553](https://github.com/nanobpm/nano-workforce/issues/1553)

## [0.293.0](https://github.com/nanobpm/nano-workforce/compare/v0.292.0...v0.293.0) (2026-12-19)

### Features

* **cockpit:** show command and session compute in Agent Instance History ([#1590](https://github.com/nanobpm/nano-workforce/issues/1590)) ([0ea5521](https://github.com/nanobpm/nano-workforce/commit/0ea5521a58744ff3d379e77722225e1b0fa21b1a)), closes [#1556](https://github.com/nanobpm/nano-workforce/issues/1556)

## [0.292.0](https://github.com/nanobpm/nano-workforce/compare/v0.291.0...v0.292.0) (2026-12-19)

### Features

* **lock:** bound the convergence loop's repo-lock wait with drainTimeout ([#1587](https://github.com/nanobpm/nano-workforce/issues/1587)) ([79085a9](https://github.com/nanobpm/nano-workforce/commit/79085a9658256d7f9cce4e5e3c2892d135349476)), closes [#1318](https://github.com/nanobpm/nano-workforce/issues/1318)
* **merge:** turn off automatic overlap ordering by default ([#1501](https://github.com/nanobpm/nano-workforce/issues/1501)) ([6d5a37a](https://github.com/nanobpm/nano-workforce/commit/6d5a37a7f261d84348339ad245e2c53dfa32a99f)), closes [#1496](https://github.com/nanobpm/nano-workforce/issues/1496)

### Bug Fixes

* **merge-queue:** wire a live trial-merge runner and bound queued without a queue entry ([#1541](https://github.com/nanobpm/nano-workforce/issues/1541)) ([3812b28](https://github.com/nanobpm/nano-workforce/commit/3812b281328706552835aa5f0da9e7e0c36c19d3)), closes [#1474](https://github.com/nanobpm/nano-workforce/issues/1474)
* **merge:** produce a head CI run when required checks are absent on a non-draft PR ([#1480](https://github.com/nanobpm/nano-workforce/issues/1480)) ([98f4499](https://github.com/nanobpm/nano-workforce/commit/98f4499c6e6aeefa80aa4512726ea313e615c6ac)), closes [#1478](https://github.com/nanobpm/nano-workforce/issues/1478) [#1246](https://github.com/nanobpm/nano-workforce/issues/1246)

## [0.291.0](https://github.com/nanobpm/nano-workforce/compare/v0.290.0...v0.291.0) (2026-12-19)

### Features

* **compute:** classify shell command family and scope without retaining arguments ([#1573](https://github.com/nanobpm/nano-workforce/issues/1573)) ([4347dfc](https://github.com/nanobpm/nano-workforce/commit/4347dfca44a98873abbc95f5619917966dde87ba)), closes [#1554](https://github.com/nanobpm/nano-workforce/issues/1554)

## [0.290.0](https://github.com/nanobpm/nano-workforce/compare/v0.289.0...v0.290.0) (2026-12-19)

### Features

* **compute:** parse Bash resource measurements from Agent History ([#1574](https://github.com/nanobpm/nano-workforce/issues/1574)) ([e2a8ebc](https://github.com/nanobpm/nano-workforce/commit/e2a8ebc6a8ff9bb03022807f220c5729a574ce53)), closes [#1552](https://github.com/nanobpm/nano-workforce/issues/1552)

### Performance Improvements

* **friction:** dedupe in-progress sweep re-activations and widen byte accounting ([#1571](https://github.com/nanobpm/nano-workforce/issues/1571)) ([184a132](https://github.com/nanobpm/nano-workforce/commit/184a132d278f1b46afce7f8df8464565f05660ed)), closes [#1536](https://github.com/nanobpm/nano-workforce/issues/1536) [#1536](https://github.com/nanobpm/nano-workforce/issues/1536)

### Code Refactoring

* **contracts:** register the ProcessObservation type contract ([#1567](https://github.com/nanobpm/nano-workforce/issues/1567)) ([7da027e](https://github.com/nanobpm/nano-workforce/commit/7da027e57a2ec514c18ee75f626b76d1c62cb4ec)), closes [#1485](https://github.com/nanobpm/nano-workforce/issues/1485)

## [0.289.0](https://github.com/nanobpm/nano-workforce/compare/v0.288.0...v0.289.0) (2026-12-19)

### Features

* **lock:** acquire and release the repo lock in the convergence loop ([#1364](https://github.com/nanobpm/nano-workforce/issues/1364)) ([8287a99](https://github.com/nanobpm/nano-workforce/commit/8287a99fda76082c31208d29dfbbf10713cfc786)), closes [#1316](https://github.com/nanobpm/nano-workforce/issues/1316)

## [0.288.0](https://github.com/nanobpm/nano-workforce/compare/v0.287.1...v0.288.0) (2026-12-19)

### Features

* **auto-accept,overlap:** harden authorization and ordering ([#1457](https://github.com/nanobpm/nano-workforce/issues/1457)) ([48f896d](https://github.com/nanobpm/nano-workforce/commit/48f896dc16fe8d24bcd3e5ed5e334d9038e89dab)), closes [#1139](https://github.com/nanobpm/nano-workforce/issues/1139) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139) [#1139](https://github.com/nanobpm/nano-workforce/issues/1139)

### Bug Fixes

* **follow-ups:** bind branch-matched follow-ups to the producing run's window ([#1546](https://github.com/nanobpm/nano-workforce/issues/1546)) ([f7db50a](https://github.com/nanobpm/nano-workforce/commit/f7db50a670dda8fc65763a1b175ad88ae8b04239)), closes [#1519](https://github.com/nanobpm/nano-workforce/issues/1519)

## [0.287.1](https://github.com/nanobpm/nano-workforce/compare/v0.287.0...v0.287.1) (2026-12-19)

### Bug Fixes

* **merge:** retry and log transient review-backstop reads before failing closed ([#1547](https://github.com/nanobpm/nano-workforce/issues/1547)) ([0345a00](https://github.com/nanobpm/nano-workforce/commit/0345a00a9bb09d8ad08ba0b79f18633703fa59ca)), closes [#1505](https://github.com/nanobpm/nano-workforce/issues/1505)
* **poller:** pass live steward grants into the assessment wakeup check ([#1545](https://github.com/nanobpm/nano-workforce/issues/1545)) ([dede8be](https://github.com/nanobpm/nano-workforce/commit/dede8be6bf934b2ca46fb81928f72f13e0614822)), closes [#1525](https://github.com/nanobpm/nano-workforce/issues/1525)

## [0.287.0](https://github.com/nanobpm/nano-workforce/compare/v0.286.0...v0.287.0) (2026-12-19)

### Features

* **capacity:** index-backed latest-sample lookup and accessible chart data tables ([#1483](https://github.com/nanobpm/nano-workforce/issues/1483)) ([944987a](https://github.com/nanobpm/nano-workforce/commit/944987a37b40dee5cefe2db73ec8fc1d2ccfc4b4)), closes [#1327](https://github.com/nanobpm/nano-workforce/issues/1327)

## [0.286.0](https://github.com/nanobpm/nano-workforce/compare/v0.285.3...v0.286.0) (2026-12-19)

### Features

* **convergence:** a clean rebase keeps converged status (no new review round) ([#1502](https://github.com/nanobpm/nano-workforce/issues/1502)) ([8662f33](https://github.com/nanobpm/nano-workforce/commit/8662f338064290dafb1ec7480ef3019a686fa63c)), closes [#1497](https://github.com/nanobpm/nano-workforce/issues/1497)
* **steward:** add NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT project default for autoResolveEscalations ([#1371](https://github.com/nanobpm/nano-workforce/issues/1371)) ([56b817e](https://github.com/nanobpm/nano-workforce/commit/56b817e1650bc66adbbee46ed4ad5a0b407238ff)), closes [#1357](https://github.com/nanobpm/nano-workforce/issues/1357)

### Bug Fixes

* **friction:** read only the sweep window of agent instances and bound every agent-instance reader ([#1499](https://github.com/nanobpm/nano-workforce/issues/1499)) ([d35950b](https://github.com/nanobpm/nano-workforce/commit/d35950bf7868a2a6f39e712507ac0e9d7a345826)), closes [#1491](https://github.com/nanobpm/nano-workforce/issues/1491)

## [0.285.3](https://github.com/nanobpm/nano-workforce/compare/v0.285.2...v0.285.3) (2026-12-19)

### Bug Fixes

* **poller:** reserve a review-sweep budget so quota pacing never suppresses review detection ([#1528](https://github.com/nanobpm/nano-workforce/issues/1528)) ([87d6f13](https://github.com/nanobpm/nano-workforce/commit/87d6f13cccf134bb1de16dc51922889f1a313234)), closes [#1421](https://github.com/nanobpm/nano-workforce/issues/1421)

## [0.285.2](https://github.com/nanobpm/nano-workforce/compare/v0.285.1...v0.285.2) (2026-12-19)

### Performance Improvements

* **test:** boot the app from a migrated template and drain once per boot ([#1476](https://github.com/nanobpm/nano-workforce/issues/1476)) ([8f53c79](https://github.com/nanobpm/nano-workforce/commit/8f53c790a604e994ed590001fe865e83ee8f9537)), closes [#test-boot](https://github.com/nanobpm/nano-workforce/issues/test-boot) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468) [#1468](https://github.com/nanobpm/nano-workforce/issues/1468)

## [0.285.1](https://github.com/nanobpm/nano-workforce/compare/v0.285.0...v0.285.1) (2026-12-19)

### Bug Fixes

* **escalations:** reconcile the escalation list against the engine and answer unprojected tasks ([#1482](https://github.com/nanobpm/nano-workforce/issues/1482)) ([99deb2e](https://github.com/nanobpm/nano-workforce/commit/99deb2e85a170a6d9f9431c1ab4b6b4157cbeb6e)), closes [#1479](https://github.com/nanobpm/nano-workforce/issues/1479)

### Performance Improvements

* **layout:** reuse a persistent pool of layout workers instead of spawning one per compile ([#1481](https://github.com/nanobpm/nano-workforce/issues/1481)) ([8efe0ea](https://github.com/nanobpm/nano-workforce/commit/8efe0ea84e20d00a66847cf0afee8378043ae208)), closes [#1469](https://github.com/nanobpm/nano-workforce/issues/1469) [#1516](https://github.com/nanobpm/nano-workforce/issues/1516) [#854](https://github.com/nanobpm/nano-workforce/issues/854)

## [0.285.0](https://github.com/nanobpm/nano-workforce/compare/v0.284.0...v0.285.0) (2026-12-19)

### Features

* **follow-ups:** harvest agent-filed follow-ups on merge and surface them as a task (or auto-dispatch) ([#1264](https://github.com/nanobpm/nano-workforce/issues/1264)) ([83f8e44](https://github.com/nanobpm/nano-workforce/commit/83f8e44fd83d8eb32d55e303e190c853631a7130)), closes [#1259](https://github.com/nanobpm/nano-workforce/issues/1259) [#1409](https://github.com/nanobpm/nano-workforce/issues/1409)
* **lock:** drainTimeout escalation for a repo-lock wait ([#1504](https://github.com/nanobpm/nano-workforce/issues/1504)) ([b777d81](https://github.com/nanobpm/nano-workforce/commit/b777d8129aa93632f2f72832197aa59fc09125f7)), closes [#1318](https://github.com/nanobpm/nano-workforce/issues/1318)
* **steward:** agent-assessed Copilot closer-look gates with abstain rules and a per-PR round cap ([#1370](https://github.com/nanobpm/nano-workforce/issues/1370)) ([5b77a82](https://github.com/nanobpm/nano-workforce/commit/5b77a82e0eea9826c5a8d8ea9b5ad0b5d2dcc306)), closes [#1358](https://github.com/nanobpm/nano-workforce/issues/1358)

### Bug Fixes

* **converge:** re-check for a landed review before the review-wait timeout escalates ([#1399](https://github.com/nanobpm/nano-workforce/issues/1399)) ([824fe60](https://github.com/nanobpm/nano-workforce/commit/824fe60b7aed8f7f12318abbc109c59d5c5e5bf0)), closes [#791](https://github.com/nanobpm/nano-workforce/issues/791) [#1390](https://github.com/nanobpm/nano-workforce/issues/1390) [#1390](https://github.com/nanobpm/nano-workforce/issues/1390)
* **delivery-graph:** add a pr 'released' gate bound to the emitted PR ([#1495](https://github.com/nanobpm/nano-workforce/issues/1495)) ([73d6246](https://github.com/nanobpm/nano-workforce/commit/73d62466c0ec2401b7c34da8cefa61953d153f05)), closes [#1493](https://github.com/nanobpm/nano-workforce/issues/1493)
* **deps:** wake stranded wait-deps merge loops from engine subscriptions ([#1492](https://github.com/nanobpm/nano-workforce/issues/1492)) ([a815e75](https://github.com/nanobpm/nano-workforce/commit/a815e756caf74d9bf221e6c27a099caaee7ee4ce)), closes [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489) [#1489](https://github.com/nanobpm/nano-workforce/issues/1489)

## [0.284.0](https://github.com/nanobpm/nano-workforce/compare/v0.283.2...v0.284.0) (2026-12-18)

### Features

* **velocity:** bucket merged-per-day by the viewer's timezone ([#1532](https://github.com/nanobpm/nano-workforce/issues/1532)) ([4de029b](https://github.com/nanobpm/nano-workforce/commit/4de029be2defb05026fbf1ffe4d8541768fa8e4b)), closes [nanobpm/nano-ide#705](https://github.com/nanobpm/nano-ide/issues/705) [#364](https://github.com/nanobpm/nano-workforce/issues/364)

### Bug Fixes

* **overlap:** authenticate merge-tree fetch correctly and ignore gitignored conflicts ([#1530](https://github.com/nanobpm/nano-workforce/issues/1530)) ([22becbe](https://github.com/nanobpm/nano-workforce/commit/22becbea9676bb621279b12d4da03eba73461d38)), closes [#1427](https://github.com/nanobpm/nano-workforce/issues/1427)

## [0.283.2](https://github.com/nanobpm/nano-workforce/compare/v0.283.1...v0.283.2) (2026-12-18)

### Performance Improvements

* **overlap:** yield parked leaders and cache overlap reads per poll pass ([#1513](https://github.com/nanobpm/nano-workforce/issues/1513)) ([ae134d4](https://github.com/nanobpm/nano-workforce/commit/ae134d4f877b0107571b579719102e115f116f60)), closes [#1416](https://github.com/nanobpm/nano-workforce/issues/1416)

## [0.283.1](https://github.com/nanobpm/nano-workforce/compare/v0.283.0...v0.283.1) (2026-12-18)

### Code Refactoring

* **engine:** use oca-js directly (native Falcon with auth) instead of nano-sdk ([#1488](https://github.com/nanobpm/nano-workforce/issues/1488)) ([cc31d0a](https://github.com/nanobpm/nano-workforce/commit/cc31d0a49400e291959dad1568121b6fb627a866)), closes [#1486](https://github.com/nanobpm/nano-workforce/issues/1486)

## [0.283.0](https://github.com/nanobpm/nano-workforce/compare/v0.282.1...v0.283.0) (2026-12-18)

### Features

* **ui:** use the full page width and content-sized panels (adopt nano-ide[#699](https://github.com/nanobpm/nano-workforce/issues/699)) ([#1503](https://github.com/nanobpm/nano-workforce/issues/1503)) ([d5d632c](https://github.com/nanobpm/nano-workforce/commit/d5d632ceb6b1f4c9efda7c6c88c80faac542a70e)), closes [#1340](https://github.com/nanobpm/nano-workforce/issues/1340)

## [0.282.1](https://github.com/nanobpm/nano-workforce/compare/v0.282.0...v0.282.1) (2026-12-18)

### Performance Improvements

* scope agent-job wait-state lookups and batch blockedOn probes ([#1517](https://github.com/nanobpm/nano-workforce/issues/1517)) ([04ba385](https://github.com/nanobpm/nano-workforce/commit/04ba385bf1de998ed219c3ab2bc421c10001a912)), closes [#1509](https://github.com/nanobpm/nano-workforce/issues/1509)

## [0.282.0](https://github.com/nanobpm/nano-workforce/compare/v0.281.0...v0.282.0) (2026-12-18)

### Features

* **convergence:** severity-gate and budget the adversarial-review stage, record its hit rate ([#1381](https://github.com/nanobpm/nano-workforce/issues/1381)) ([4d189d1](https://github.com/nanobpm/nano-workforce/commit/4d189d154ecee57d331ff5b5fd9c946e7c09594f)), closes [#1361](https://github.com/nanobpm/nano-workforce/issues/1361)
* show delivery-graph human prompt in the inbox via urban scope-chain prefill ([#1512](https://github.com/nanobpm/nano-workforce/issues/1512)) ([8743004](https://github.com/nanobpm/nano-workforce/commit/87430046a56cb018944fb16056bf676dc2a1c9c5)), closes [#1229](https://github.com/nanobpm/nano-workforce/issues/1229)

## [0.281.0](https://github.com/nanobpm/nano-workforce/compare/v0.280.0...v0.281.0) (2026-12-18)

### Features

* **readiness:** let start-feature set the readiness probe timeout ([#1387](https://github.com/nanobpm/nano-workforce/issues/1387)) ([7748cc6](https://github.com/nanobpm/nano-workforce/commit/7748cc6ba987ab3d2fc9a95ffce52474096b6633)), closes [#1375](https://github.com/nanobpm/nano-workforce/issues/1375) [#1375](https://github.com/nanobpm/nano-workforce/issues/1375)

## [0.280.0](https://github.com/nanobpm/nano-workforce/compare/v0.279.0...v0.280.0) (2026-12-18)

### Features

* **lock:** delivery-graph agent steps acquire the repo lock ([#1363](https://github.com/nanobpm/nano-workforce/issues/1363)) ([0823dfa](https://github.com/nanobpm/nano-workforce/commit/0823dfaaa19d56ebd8e1ef5abfd325bf3688294e)), closes [#1348](https://github.com/nanobpm/nano-workforce/issues/1348) [#1201](https://github.com/nanobpm/nano-workforce/issues/1201) [#1372](https://github.com/nanobpm/nano-workforce/issues/1372)

## [0.279.0](https://github.com/nanobpm/nano-workforce/compare/v0.278.1...v0.279.0) (2026-12-18)

### Features

* **overlap:** areas and edit-anywhere files in the merge-protocol descriptor ([#1455](https://github.com/nanobpm/nano-workforce/issues/1455)) ([631f642](https://github.com/nanobpm/nano-workforce/commit/631f6425d969502fb8ff0cb4acb9a6794b42bcde)), closes [#1293](https://github.com/nanobpm/nano-workforce/issues/1293)
* **retro:** emit typed process-observation feed-forward to the domain-signal plane ([#1447](https://github.com/nanobpm/nano-workforce/issues/1447)) ([43543a8](https://github.com/nanobpm/nano-workforce/commit/43543a8b62c6b06d58882d6098aed45745bba3be)), closes [#85](https://github.com/nanobpm/nano-workforce/issues/85)

### Bug Fixes

* **convergence:** retry failed Copilot review requests and re-request on a review-wait timeout with no request ([#1471](https://github.com/nanobpm/nano-workforce/issues/1471)) ([36b07d3](https://github.com/nanobpm/nano-workforce/commit/36b07d369dd63c40f8d9af41592c9f3bc307e629)), closes [#1470](https://github.com/nanobpm/nano-workforce/issues/1470)
* **escalations:** project orphaned merge-loop wait-merge-answer onto its PR ([#1451](https://github.com/nanobpm/nano-workforce/issues/1451)) ([30cf136](https://github.com/nanobpm/nano-workforce/commit/30cf13697f7beb295f694905f218a444502740db)), closes [#940](https://github.com/nanobpm/nano-workforce/issues/940)
* **friction:** group equivalent errors across home-directory worktrees ([#1490](https://github.com/nanobpm/nano-workforce/issues/1490)) ([09f77ab](https://github.com/nanobpm/nano-workforce/commit/09f77ab11186d3ae3a936c528921f5561bc59ded)), closes [#1420](https://github.com/nanobpm/nano-workforce/issues/1420)
* **orphan-sweep:** don't re-raise PRs an operator deliberately took out of nwf ([#1388](https://github.com/nanobpm/nano-workforce/issues/1388)) ([b681638](https://github.com/nanobpm/nano-workforce/commit/b6816382d97a304b528d8bef76b8b38b95e1fe1b)), closes [#1379](https://github.com/nanobpm/nano-workforce/issues/1379)
* **poller:** bound every GitHub transport call with a cancellable deadline ([#1453](https://github.com/nanobpm/nano-workforce/issues/1453)) ([547ae43](https://github.com/nanobpm/nano-workforce/commit/547ae438520751e8133f18ac38a58930884faf20)), closes [#1406](https://github.com/nanobpm/nano-workforce/issues/1406)
* **reconcile:** report clamped round budgets and discarded dependency references ([#1487](https://github.com/nanobpm/nano-workforce/issues/1487)) ([e512d76](https://github.com/nanobpm/nano-workforce/commit/e512d76f6b308350d0a95496225b12d15c2a0f96)), closes [#1426](https://github.com/nanobpm/nano-workforce/issues/1426)
* **scope-integrity:** skip commit-body scan when the repo squash-merges with PR_BODY ([#1448](https://github.com/nanobpm/nano-workforce/issues/1448)) ([a7169ef](https://github.com/nanobpm/nano-workforce/commit/a7169ef3d7807cd764ccf16bb751838c060ce0db)), closes [#1425](https://github.com/nanobpm/nano-workforce/issues/1425)

### Code Refactoring

* **delivery-graph:** re-fold parked-node read onto USER_TASK wait states ([#1462](https://github.com/nanobpm/nano-workforce/issues/1462)) ([c0e5001](https://github.com/nanobpm/nano-workforce/commit/c0e5001d5022b5f25edb996a7e014ff6d679751c)), closes [#594](https://github.com/nanobpm/nano-workforce/issues/594) [#596](https://github.com/nanobpm/nano-workforce/issues/596)

## [0.278.1](https://github.com/nanobpm/nano-workforce/compare/v0.278.0...v0.278.1) (2026-12-18)

### Bug Fixes

* **merge-queue:** stop treating present batch-mates as innocence of a merge-group failure ([#1475](https://github.com/nanobpm/nano-workforce/issues/1475)) ([74acfdd](https://github.com/nanobpm/nano-workforce/commit/74acfdd92c21ccabcff5124395de41d72ddae9f6)), closes [#1472](https://github.com/nanobpm/nano-workforce/issues/1472)

## [0.278.0](https://github.com/nanobpm/nano-workforce/compare/v0.277.0...v0.278.0) (2026-12-18)

### Features

* **friction:** durable replay of failed friction filings ([#1414](https://github.com/nanobpm/nano-workforce/issues/1414)) ([6321708](https://github.com/nanobpm/nano-workforce/commit/63217084a31f38ba460ddb207ffcd7d5c6ef7ee0)), closes [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078)
* **spec:** x-idempotency-key on start doors for d8ctl ([#1445](https://github.com/nanobpm/nano-workforce/issues/1445)) ([975a656](https://github.com/nanobpm/nano-workforce/commit/975a656c1fdd7997055e9be3629766be7c07b7c6)), closes [#1062](https://github.com/nanobpm/nano-workforce/issues/1062)

### Performance Improvements

* **agentic:** read transcript list byteLength/chunkCount from stream metadata ([#1477](https://github.com/nanobpm/nano-workforce/issues/1477)) ([a033ad9](https://github.com/nanobpm/nano-workforce/commit/a033ad99f4fa6231c45f02829f3784efae40e527)), closes [#233](https://github.com/nanobpm/nano-workforce/issues/233)

### Build System

* **deps:** bump @nanobpm/agentic to ^0.16.1 and redact nwf secrets in transcripts ([#1463](https://github.com/nanobpm/nano-workforce/issues/1463)) ([eb45f08](https://github.com/nanobpm/nano-workforce/commit/eb45f08d2d892b9b4ead1313b71b68bf83408753)), closes [#1208](https://github.com/nanobpm/nano-workforce/issues/1208)

## [0.277.0](https://github.com/nanobpm/nano-workforce/compare/v0.276.0...v0.277.0) (2026-12-18)

### Features

* **observability:** map porcelain gh commands to their actual rate-limit pool ([#1440](https://github.com/nanobpm/nano-workforce/issues/1440)) ([035326a](https://github.com/nanobpm/nano-workforce/commit/035326a10d3b9fab1a75f503c6858ce3585375fa)), closes [#1429](https://github.com/nanobpm/nano-workforce/issues/1429)

### Bug Fixes

* close the non-conventional PR-title failure class ([#1439](https://github.com/nanobpm/nano-workforce/issues/1439)) ([4b8216f](https://github.com/nanobpm/nano-workforce/commit/4b8216f211d08ec7eaa10200c476d1030d34f6ba)), closes [#363](https://github.com/nanobpm/nano-workforce/issues/363)
* **converge:** report discarded dependency references as ignored with a reason ([#1434](https://github.com/nanobpm/nano-workforce/issues/1434)) ([60965d9](https://github.com/nanobpm/nano-workforce/commit/60965d95adf2f80ca8f95d1ac6f73bddef37d2c1)), closes [#1328](https://github.com/nanobpm/nano-workforce/issues/1328)
* **delivery-graph:** keep skipped-path diagnostics and routing prompts consistent ([#1443](https://github.com/nanobpm/nano-workforce/issues/1443)) ([a3dba36](https://github.com/nanobpm/nano-workforce/commit/a3dba363fff229d1c4a0e7c40ca35428cf253195)), closes [#1335](https://github.com/nanobpm/nano-workforce/issues/1335)
* read issues with a TTY-independent gh --json command ([#1467](https://github.com/nanobpm/nano-workforce/issues/1467)) ([487e2ed](https://github.com/nanobpm/nano-workforce/commit/487e2ed2e45c43b941694860ab7e6318ffd47cc0)), closes [#1464](https://github.com/nanobpm/nano-workforce/issues/1464)
* **steward:** link delivery auto-resolutions to their run; fail-closed admitted-epic opt-in ([#1454](https://github.com/nanobpm/nano-workforce/issues/1454)) ([4657389](https://github.com/nanobpm/nano-workforce/commit/46573890071f94d8baa018b8a559b4fa146ef94f)), closes [#895](https://github.com/nanobpm/nano-workforce/issues/895)
* **unmanaged-prs:** make the adoption scan's multi-row DB writes atomic ([#1270](https://github.com/nanobpm/nano-workforce/issues/1270)) ([e3bbba1](https://github.com/nanobpm/nano-workforce/commit/e3bbba1e1c20f7fb5f0105c9de01946671b7f2f7)), closes [#1234](https://github.com/nanobpm/nano-workforce/issues/1234) [#1210](https://github.com/nanobpm/nano-workforce/issues/1210)

## [0.276.0](https://github.com/nanobpm/nano-workforce/compare/v0.275.0...v0.276.0) (2026-12-18)

### Features

* **capacity:** true all-types hourly aggregate, mergeable wait distribution, host-filtered idle-while-queued ([#1452](https://github.com/nanobpm/nano-workforce/issues/1452)) ([252a5c8](https://github.com/nanobpm/nano-workforce/commit/252a5c8f7f74d1d25e171705076fe6a6aa9a4706)), closes [#1265](https://github.com/nanobpm/nano-workforce/issues/1265)
* **pages:** make delivery-graphs Compose/Staged/Library panels collapsible ([#1458](https://github.com/nanobpm/nano-workforce/issues/1458)) ([5fb7b5c](https://github.com/nanobpm/nano-workforce/commit/5fb7b5cfbff58b0edc4d313e3dd4aa05d166061d)), closes [#538](https://github.com/nanobpm/nano-workforce/issues/538)

### Bug Fixes

* **delivery-graph:** order proposal supersede by stage_seq, not wall clock ([#1446](https://github.com/nanobpm/nano-workforce/issues/1446)) ([0bb9d2c](https://github.com/nanobpm/nano-workforce/commit/0bb9d2c3ee44464d7d32688a666eda44c8efe1a6)), closes [#795](https://github.com/nanobpm/nano-workforce/issues/795)
* **friction:** page agent instances in collect via the Urban paged seam ([#1461](https://github.com/nanobpm/nano-workforce/issues/1461)) ([d0dc3f7](https://github.com/nanobpm/nano-workforce/commit/d0dc3f71e0b762cc8097826ca8db50e288a65e2c)), closes [#1460](https://github.com/nanobpm/nano-workforce/issues/1460)

### Documentation

* **api:** add examples to free-form OpenAPI parameters ([#1268](https://github.com/nanobpm/nano-workforce/issues/1268)) ([22a9dee](https://github.com/nanobpm/nano-workforce/commit/22a9deeef5832a4104140f8a6279773a5dba20eb)), closes [#1053](https://github.com/nanobpm/nano-workforce/issues/1053) [#1053](https://github.com/nanobpm/nano-workforce/issues/1053) [#1360](https://github.com/nanobpm/nano-workforce/issues/1360)
* **lineage:** record the lineage projection audit conclusion ([#1459](https://github.com/nanobpm/nano-workforce/issues/1459)) ([4cb545e](https://github.com/nanobpm/nano-workforce/commit/4cb545ef13bafef0534ec7b38fd4cb877f9844ed)), closes [#412](https://github.com/nanobpm/nano-workforce/issues/412) [#412](https://github.com/nanobpm/nano-workforce/issues/412) [#412](https://github.com/nanobpm/nano-workforce/issues/412)

## [0.275.0](https://github.com/nanobpm/nano-workforce/compare/v0.274.2...v0.275.0) (2026-12-18)

### Features

* **convergence:** open implement PRs as drafts and mark ready after the first-push adversarial pass ([#1417](https://github.com/nanobpm/nano-workforce/issues/1417)) ([c6a25a4](https://github.com/nanobpm/nano-workforce/commit/c6a25a4591535da1ca7c53cff810e9b86ee07e45)), closes [#846](https://github.com/nanobpm/nano-workforce/issues/846)

### Code Refactoring

* **agentic:** import transcript vocab from @nanobpm/agentic/transcript and retire the local fork ([#1456](https://github.com/nanobpm/nano-workforce/issues/1456)) ([8348b62](https://github.com/nanobpm/nano-workforce/commit/8348b6260b950222490caa607d4b8d740fe5ab1e)), closes [#620](https://github.com/nanobpm/nano-workforce/issues/620)

## [0.274.2](https://github.com/nanobpm/nano-workforce/compare/v0.274.1...v0.274.2) (2026-12-18)

### Bug Fixes

* **convergence:** fail fast on a missing PR workspace and record the servicing worker ([#1450](https://github.com/nanobpm/nano-workforce/issues/1450)) ([fc0d824](https://github.com/nanobpm/nano-workforce/commit/fc0d824e74760fcee60f892eaa85b3d758727a36)), closes [#1424](https://github.com/nanobpm/nano-workforce/issues/1424)
* **convergence:** reject cross-repo (fork) PRs at submit with a 400 ([#1442](https://github.com/nanobpm/nano-workforce/issues/1442)) ([7d5644a](https://github.com/nanobpm/nano-workforce/commit/7d5644abcd462b7b5ab49ba0d1ed0429a3d022d2)), closes [#969](https://github.com/nanobpm/nano-workforce/issues/969)
* **merge:** harden merge-train eviction — generation-scoped withdrawals, prospective lane order, lock-section deadlines ([#1428](https://github.com/nanobpm/nano-workforce/issues/1428)) ([c945573](https://github.com/nanobpm/nano-workforce/commit/c9455730ac73d978685c05e398a5520d3984d850)), closes [#1246](https://github.com/nanobpm/nano-workforce/issues/1246)
* **prompt:** name the routing facts a skipped producer must still populate ([#1438](https://github.com/nanobpm/nano-workforce/issues/1438)) ([70f9052](https://github.com/nanobpm/nano-workforce/commit/70f90524228c4530604d838749d31ca225426b0a)), closes [#1402](https://github.com/nanobpm/nano-workforce/issues/1402)

## [0.274.1](https://github.com/nanobpm/nano-workforce/compare/v0.274.0...v0.274.1) (2026-12-18)

### Documentation

* **skill:** make the agent guide CLI-first and point to the instance-served bootstrap ([#1435](https://github.com/nanobpm/nano-workforce/issues/1435)) ([5bb3494](https://github.com/nanobpm/nano-workforce/commit/5bb3494a7d6c0316d3f97dfc38e0d83f586e211f)), closes [#1378](https://github.com/nanobpm/nano-workforce/issues/1378)

## [0.274.0](https://github.com/nanobpm/nano-workforce/compare/v0.273.1...v0.274.0) (2026-12-17)

### Features

* **observability:** measure GitHub quota spend per pool, nwf stage and agent command ([#1360](https://github.com/nanobpm/nano-workforce/issues/1360)) ([ea013ce](https://github.com/nanobpm/nano-workforce/commit/ea013cef86c5adec4c93f34b0ce00fff42adcc9d)), closes [#1345](https://github.com/nanobpm/nano-workforce/issues/1345) [#1354](https://github.com/nanobpm/nano-workforce/issues/1354)

### Documentation

* **skill:** teach the driver skill to hot-reload a worker host's supervisor ([#1432](https://github.com/nanobpm/nano-workforce/issues/1432)) ([8cac853](https://github.com/nanobpm/nano-workforce/commit/8cac8534768458308f25d33a56562cf25402cd75)), closes [#1353](https://github.com/nanobpm/nano-workforce/issues/1353)

## [0.273.1](https://github.com/nanobpm/nano-workforce/compare/v0.273.0...v0.273.1) (2026-12-17)

### Bug Fixes

* **delivery-graph:** create/adopt PR after supervisor push before the required-PR producer gate ([#1312](https://github.com/nanobpm/nano-workforce/issues/1312)) ([a036899](https://github.com/nanobpm/nano-workforce/commit/a036899654ac28acc17939fe08ddd54227842b26)), closes [#1201](https://github.com/nanobpm/nano-workforce/issues/1201)

## [0.273.0](https://github.com/nanobpm/nano-workforce/compare/v0.272.1...v0.273.0) (2026-12-17)

### Features

* **overlap:** readiness-first leaders, real-conflict check, head-of-line cap ([#1324](https://github.com/nanobpm/nano-workforce/issues/1324)) ([45c3117](https://github.com/nanobpm/nano-workforce/commit/45c31171070a06e25d58bce77ff5a611501ed74a)), closes [#1279](https://github.com/nanobpm/nano-workforce/issues/1279) [#1210](https://github.com/nanobpm/nano-workforce/issues/1210)

## [0.272.1](https://github.com/nanobpm/nano-workforce/compare/v0.272.0...v0.272.1) (2026-12-17)

### Bug Fixes

* **converge:** report an adopted loop as 200 with the live key and a structured reconcile report ([#1311](https://github.com/nanobpm/nano-workforce/issues/1311)) ([cbe54f5](https://github.com/nanobpm/nano-workforce/commit/cbe54f598d2ba91618d93c3f259e54e6ed07fc9b)), closes [#1125](https://github.com/nanobpm/nano-workforce/issues/1125) [#1140](https://github.com/nanobpm/nano-workforce/issues/1140)

## [0.272.0](https://github.com/nanobpm/nano-workforce/compare/v0.271.1...v0.272.0) (2026-12-17)

### Features

* **read-models:** render operator-cancel cancelled status on feature, epic and PR read models ([#1288](https://github.com/nanobpm/nano-workforce/issues/1288)) ([8001a54](https://github.com/nanobpm/nano-workforce/commit/8001a54f1dfbf77fbb0f26261f6b6c84441e6ff9)), closes [#995](https://github.com/nanobpm/nano-workforce/issues/995)

## [0.271.1](https://github.com/nanobpm/nano-workforce/compare/v0.271.0...v0.271.1) (2026-12-17)

### Bug Fixes

* **feature:** race-free intake launch claim + engine-completion-gated dismissability ([#1329](https://github.com/nanobpm/nano-workforce/issues/1329)) ([081dd15](https://github.com/nanobpm/nano-workforce/commit/081dd15901f5b7c4600c7e078669951a3ef4fde2)), closes [#810](https://github.com/nanobpm/nano-workforce/issues/810) [#810](https://github.com/nanobpm/nano-workforce/issues/810)

## [0.271.0](https://github.com/nanobpm/nano-workforce/compare/v0.270.0...v0.271.0) (2026-12-17)

### Features

* **converge:** closer-look assessor agent for thread-less verdicts ([#1401](https://github.com/nanobpm/nano-workforce/issues/1401)) ([20419cf](https://github.com/nanobpm/nano-workforce/commit/20419cf6cc37983ec7983607162a54f876b3dd59)), closes [#1398](https://github.com/nanobpm/nano-workforce/issues/1398)

## [0.270.0](https://github.com/nanobpm/nano-workforce/compare/v0.269.0...v0.270.0) (2026-12-17)

### Features

* **overlap:** re-evaluate overlap ordering by readiness on every poll ([#1400](https://github.com/nanobpm/nano-workforce/issues/1400)) ([0a764c9](https://github.com/nanobpm/nano-workforce/commit/0a764c929958f0c11db3ad1341c1434b6d90477c)), closes [#1397](https://github.com/nanobpm/nano-workforce/issues/1397)

## [0.269.0](https://github.com/nanobpm/nano-workforce/compare/v0.268.0...v0.269.0) (2026-12-17)

### Features

* **delivery-graph:** require an explicit completion policy on PR-producing agent nodes ([#1301](https://github.com/nanobpm/nano-workforce/issues/1301)) ([32233dd](https://github.com/nanobpm/nano-workforce/commit/32233dd3ee186aea641b0c923fbbee2d7362b181)), closes [#553](https://github.com/nanobpm/nano-workforce/issues/553)

## [0.268.0](https://github.com/nanobpm/nano-workforce/compare/v0.267.0...v0.268.0) (2026-12-17)

### Features

* **lock:** wire repo lock into plan-fanout.bpmn ([#1405](https://github.com/nanobpm/nano-workforce/issues/1405)) ([e9cca95](https://github.com/nanobpm/nano-workforce/commit/e9cca950a635a2a7872d83d6347c5fb9098f3f05)), closes [#1317](https://github.com/nanobpm/nano-workforce/issues/1317)

### Bug Fixes

* **merge:** route a deterministic merge-group failure to a fix round instead of re-enqueueing forever ([#1395](https://github.com/nanobpm/nano-workforce/issues/1395)) ([228ea84](https://github.com/nanobpm/nano-workforce/commit/228ea8412c88c4485265735ffd021301e3c2fc22)), closes [#1391](https://github.com/nanobpm/nano-workforce/issues/1391)

## [0.267.0](https://github.com/nanobpm/nano-workforce/compare/v0.266.1...v0.267.0) (2026-12-17)

### Features

* **delivery-graph:** non-cancelling queue-wait capacity alert for never-activated agent jobs ([#1283](https://github.com/nanobpm/nano-workforce/issues/1283)) ([b877bdf](https://github.com/nanobpm/nano-workforce/commit/b877bdf364aa477d98c4dfc9abedfee240b27ff7)), closes [#1020](https://github.com/nanobpm/nano-workforce/issues/1020)

## [0.266.1](https://github.com/nanobpm/nano-workforce/compare/v0.266.0...v0.266.1) (2026-12-17)

### Bug Fixes

* **convergence:** reconcile GitHub review state before escalating on review-wait timeout ([#1385](https://github.com/nanobpm/nano-workforce/issues/1385)) ([d44a49f](https://github.com/nanobpm/nano-workforce/commit/d44a49f8e58c73798a21a6e170aefe68383b005a)), closes [#791](https://github.com/nanobpm/nano-workforce/issues/791)
* **friction:** make friction filing idempotent on job replay ([#1404](https://github.com/nanobpm/nano-workforce/issues/1404)) ([f99a1e4](https://github.com/nanobpm/nano-workforce/commit/f99a1e47305a8c2afd74c40b0fa24ffd1b56b9b4)), closes [#1077](https://github.com/nanobpm/nano-workforce/issues/1077)

## [0.266.0](https://github.com/nanobpm/nano-workforce/compare/v0.265.0...v0.266.0) (2026-12-17)

### Features

* **runs:** surface implementation-agent worker/lease in run lookup before the PR opens ([#1289](https://github.com/nanobpm/nano-workforce/issues/1289)) ([b9fb9ae](https://github.com/nanobpm/nano-workforce/commit/b9fb9aeea3c5819e775398d65ceb0e9036ac3e7a)), closes [#1071](https://github.com/nanobpm/nano-workforce/issues/1071)

### Bug Fixes

* **delivery-graph:** complete nodes downstream of a skipped agent as skipped ([#1302](https://github.com/nanobpm/nano-workforce/issues/1302)) ([bb42a50](https://github.com/nanobpm/nano-workforce/commit/bb42a50467fa1fed0ba23ffbddf5812f49d7b7ce)), closes [#1028](https://github.com/nanobpm/nano-workforce/issues/1028)

## [0.265.0](https://github.com/nanobpm/nano-workforce/compare/v0.264.0...v0.265.0) (2026-12-17)

### Features

* **friction:** fallback high-entropy-string redaction rule ([#1273](https://github.com/nanobpm/nano-workforce/issues/1273)) ([af90e5c](https://github.com/nanobpm/nano-workforce/commit/af90e5c8a370ce07a0e076f94af9e9064414b4f7)), closes [#1082](https://github.com/nanobpm/nano-workforce/issues/1082)
* **velocity:** configurable window for the merged-per-day chart ([#1285](https://github.com/nanobpm/nano-workforce/issues/1285)) ([935287b](https://github.com/nanobpm/nano-workforce/commit/935287b5b522ecc2ae5f9c935907970c5c565506)), closes [#347](https://github.com/nanobpm/nano-workforce/issues/347)

### Performance Improvements

* **cockpit:** slow, back off and pause agent-history polling; bound the engine search ([#1373](https://github.com/nanobpm/nano-workforce/issues/1373)) ([063ccdd](https://github.com/nanobpm/nano-workforce/commit/063ccdd71a62a6b9f66b52afec5531d37e31adbf)), closes [#1368](https://github.com/nanobpm/nano-workforce/issues/1368)

## [0.264.0](https://github.com/nanobpm/nano-workforce/compare/v0.263.2...v0.264.0) (2026-12-17)

### Features

* **sla:** three-hour (PT3H) agent SLA for senior:feature (implement) jobs ([#1337](https://github.com/nanobpm/nano-workforce/issues/1337)) ([e1f55f5](https://github.com/nanobpm/nano-workforce/commit/e1f55f5e3fda253b00559e61b530bfeb461387ba)), closes [#1336](https://github.com/nanobpm/nano-workforce/issues/1336) [#1336](https://github.com/nanobpm/nano-workforce/issues/1336) [#1336](https://github.com/nanobpm/nano-workforce/issues/1336) [#1336](https://github.com/nanobpm/nano-workforce/issues/1336)

### Bug Fixes

* **friction:** fence sweep writes with the lease holder token ([#1296](https://github.com/nanobpm/nano-workforce/issues/1296)) ([37cd402](https://github.com/nanobpm/nano-workforce/commit/37cd402836f603d5c16554c7d8411e129d74077b)), closes [#1074](https://github.com/nanobpm/nano-workforce/issues/1074) [#1075](https://github.com/nanobpm/nano-workforce/issues/1075)

### Performance Improvements

* **github:** batch PR reads into one tick-scoped GraphQL snapshot ([#1352](https://github.com/nanobpm/nano-workforce/issues/1352)) ([1bf8889](https://github.com/nanobpm/nano-workforce/commit/1bf8889893b3b2f1047c3d33f124d2c993d50840)), closes [#1344](https://github.com/nanobpm/nano-workforce/issues/1344)

## [0.263.2](https://github.com/nanobpm/nano-workforce/compare/v0.263.1...v0.263.2) (2026-12-17)

### Bug Fixes

* **workers:** fail the job on missing required variables (status, prKey) ([#1374](https://github.com/nanobpm/nano-workforce/issues/1374)) ([d5b1666](https://github.com/nanobpm/nano-workforce/commit/d5b1666129d22f51e7183db1cb9c27df9a2c9db5)), closes [#1369](https://github.com/nanobpm/nano-workforce/issues/1369)

## [0.263.1](https://github.com/nanobpm/nano-workforce/compare/v0.263.0...v0.263.1) (2026-12-17)

### Bug Fixes

* **velocity:** capacity tiles report coverage, idle-while-queued and the true deepest queue ([#1354](https://github.com/nanobpm/nano-workforce/issues/1354)) ([626169f](https://github.com/nanobpm/nano-workforce/commit/626169f37dcb61bd73c78fc60589ae3800eda869)), closes [#1343](https://github.com/nanobpm/nano-workforce/issues/1343)

## [0.263.0](https://github.com/nanobpm/nano-workforce/compare/v0.262.0...v0.263.0) (2026-12-17)

### Features

* **agent:** serve a c8ctl-extension bootstrap + generic driver skill ([#1322](https://github.com/nanobpm/nano-workforce/issues/1322)) ([7b2cb12](https://github.com/nanobpm/nano-workforce/commit/7b2cb1227f8397b51dec8e1c5466d698aac87cc1)), closes [#1310](https://github.com/nanobpm/nano-workforce/issues/1310)

## [0.262.0](https://github.com/nanobpm/nano-workforce/compare/v0.261.0...v0.262.0) (2026-12-17)

### Features

* **retro:** create/adopt the promotion PR after the supervisor push ([#1297](https://github.com/nanobpm/nano-workforce/issues/1297)) ([5276b8e](https://github.com/nanobpm/nano-workforce/commit/5276b8e72981627927b1edab09ecf3ae2cf80fdd)), closes [#1199](https://github.com/nanobpm/nano-workforce/issues/1199)
* **ui:** show staged delivery-graph proposals at the top of the Delivery graphs page ([#1342](https://github.com/nanobpm/nano-workforce/issues/1342)) ([3b913da](https://github.com/nanobpm/nano-workforce/commit/3b913da53a3c4d338f208f9787314118e837326e))

## [0.261.0](https://github.com/nanobpm/nano-workforce/compare/v0.260.2...v0.261.0) (2026-12-17)

### Features

* **delivery-graph:** compile-and-dispatch in one operator call ([#1286](https://github.com/nanobpm/nano-workforce/issues/1286)) ([c55d55c](https://github.com/nanobpm/nano-workforce/commit/c55d55cbe90922cd5af9c0e9fb33672ac9845eb4)), closes [#1061](https://github.com/nanobpm/nano-workforce/issues/1061)
* **delivery-graph:** mark pre-timeout lastProbe and report default poll cadence ([#1276](https://github.com/nanobpm/nano-workforce/issues/1276)) ([0511e16](https://github.com/nanobpm/nano-workforce/commit/0511e164bb7ffcef65429e80d52ec523e60b426d)), closes [#1080](https://github.com/nanobpm/nano-workforce/issues/1080)

### Bug Fixes

* never merge a PR the operator put on hold (autoMerge=false, human draft) ([#1314](https://github.com/nanobpm/nano-workforce/issues/1314)) ([b0cc565](https://github.com/nanobpm/nano-workforce/commit/b0cc565897bfe7c25b9cdabd35c814254cbec0d0)), closes [#1140](https://github.com/nanobpm/nano-workforce/issues/1140)
* **poller:** correlate head-current reviews submitted before waiting_since ([#1294](https://github.com/nanobpm/nano-workforce/issues/1294)) ([a22d872](https://github.com/nanobpm/nano-workforce/commit/a22d872b1fd3890b8d633edcb31de0ce4923d614)), closes [#799](https://github.com/nanobpm/nano-workforce/issues/799) [#920](https://github.com/nanobpm/nano-workforce/issues/920) [#920](https://github.com/nanobpm/nano-workforce/issues/920) [#920](https://github.com/nanobpm/nano-workforce/issues/920)
* **readiness:** raise unobservable capability/epic probes instead of reporting not-ready ([#1284](https://github.com/nanobpm/nano-workforce/issues/1284)) ([43a56a3](https://github.com/nanobpm/nano-workforce/commit/43a56a30f2a3ba89f9a86c32b42a723769c51d63)), closes [#1141](https://github.com/nanobpm/nano-workforce/issues/1141) [#1141](https://github.com/nanobpm/nano-workforce/issues/1141) [#1141](https://github.com/nanobpm/nano-workforce/issues/1141)
* serialise SQLite write transactions so record-answer never nests BEGIN ([#1313](https://github.com/nanobpm/nano-workforce/issues/1313)) ([c46d88b](https://github.com/nanobpm/nano-workforce/commit/c46d88bb635bcecb768b2eb8a6cac5e6f6d1b550)), closes [#1210](https://github.com/nanobpm/nano-workforce/issues/1210)

## [0.260.2](https://github.com/nanobpm/nano-workforce/compare/v0.260.1...v0.260.2) (2026-12-17)

### Documentation

* keep internal infrastructure details out of public artefacts ([#1355](https://github.com/nanobpm/nano-workforce/issues/1355)) ([dc645da](https://github.com/nanobpm/nano-workforce/commit/dc645da2dcb64ab6ad8fec51f3451e0739f03c66)), closes [#1347](https://github.com/nanobpm/nano-workforce/issues/1347) [#1347](https://github.com/nanobpm/nano-workforce/issues/1347)

## [0.260.1](https://github.com/nanobpm/nano-workforce/compare/v0.260.0...v0.260.1) (2026-12-17)

### Performance Improvements

* **repo-lock:** take the repository-history scan outside the lock mutex ([#1356](https://github.com/nanobpm/nano-workforce/issues/1356)) ([441dfcc](https://github.com/nanobpm/nano-workforce/commit/441dfcc6125749e1002497d351e374ec1802c634)), closes [#1338](https://github.com/nanobpm/nano-workforce/issues/1338)

## [0.260.0](https://github.com/nanobpm/nano-workforce/compare/v0.259.0...v0.260.0) (2026-12-16)

### Features

* **lock:** acquire and release the repo lock in feature.bpmn ([#1330](https://github.com/nanobpm/nano-workforce/issues/1330)) ([6de2b1e](https://github.com/nanobpm/nano-workforce/commit/6de2b1e37b03b7d93855dd7e1b61189639a10cac)), closes [#1309](https://github.com/nanobpm/nano-workforce/issues/1309) [#1315](https://github.com/nanobpm/nano-workforce/issues/1315)

## [0.259.0](https://github.com/nanobpm/nano-workforce/compare/v0.258.0...v0.259.0) (2026-12-16)

### Features

* **capacity:** sample worker idle capacity and queue depth, roll up hourly, chart it on the Velocity tab ([#1263](https://github.com/nanobpm/nano-workforce/issues/1263)) ([8d25dc5](https://github.com/nanobpm/nano-workforce/commit/8d25dc5b323e303e9ab09f314d5df5b31ef2849a)), closes [#1262](https://github.com/nanobpm/nano-workforce/issues/1262)

## [0.258.0](https://github.com/nanobpm/nano-workforce/compare/v0.257.0...v0.258.0) (2026-12-16)

### Features

* **lock:** repo lock for exclusive work (Part of [#1290](https://github.com/nanobpm/nano-workforce/issues/1290)) ([#1309](https://github.com/nanobpm/nano-workforce/issues/1309)) ([62fc156](https://github.com/nanobpm/nano-workforce/commit/62fc156a9d75f3339c836da196a3981ca3e73a11))

## [0.257.0](https://github.com/nanobpm/nano-workforce/compare/v0.256.2...v0.257.0) (2026-12-16)

### Features

* **reconcile:** open PRs for plan-local-id slice branches via verified per-run ownership ([#1295](https://github.com/nanobpm/nano-workforce/issues/1295)) ([5d9dc04](https://github.com/nanobpm/nano-workforce/commit/5d9dc0441e92da2e355d55de40c3f61e51d7497a)), closes [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198) [#1198](https://github.com/nanobpm/nano-workforce/issues/1198)

## [0.256.2](https://github.com/nanobpm/nano-workforce/compare/v0.256.1...v0.256.2) (2026-12-16)

### Bug Fixes

* **feature:** escalate a stalled readiness preflight when onTimeout = escalate ([#1304](https://github.com/nanobpm/nano-workforce/issues/1304)) ([abb88a5](https://github.com/nanobpm/nano-workforce/commit/abb88a50bd69a06afd426efdd57fbcf71d2c87b1)), closes [#1147](https://github.com/nanobpm/nano-workforce/issues/1147) [#1244](https://github.com/nanobpm/nano-workforce/issues/1244)

## [0.256.1](https://github.com/nanobpm/nano-workforce/compare/v0.256.0...v0.256.1) (2026-12-16)

### Bug Fixes

* **delivery-graph:** multi-emit wait escalation Continue must not release consumers without their facts ([#1277](https://github.com/nanobpm/nano-workforce/issues/1277)) ([a6012f6](https://github.com/nanobpm/nano-workforce/commit/a6012f66e3f6b87418f33738fb39964fe5b4ba6d)), closes [#878](https://github.com/nanobpm/nano-workforce/issues/878)
* **tests:** keep per-file test reports and bound the outer queue by --test-concurrency ([#1306](https://github.com/nanobpm/nano-workforce/issues/1306)) ([e3efa3a](https://github.com/nanobpm/nano-workforce/commit/e3efa3a6b82165164fd9f8eab7e785b2a0166e8b)), closes [#1261](https://github.com/nanobpm/nano-workforce/issues/1261)

## [0.256.0](https://github.com/nanobpm/nano-workforce/compare/v0.255.5...v0.256.0) (2026-12-16)

### Features

* **intake:** skip implement on already-delivered, closed or epic issues; close with evidence ([#1258](https://github.com/nanobpm/nano-workforce/issues/1258)) ([c24facc](https://github.com/nanobpm/nano-workforce/commit/c24facc3b7217149c6dac5e714b61a3362294499)), closes [#1254](https://github.com/nanobpm/nano-workforce/issues/1254) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#1252](https://github.com/nanobpm/nano-workforce/issues/1252)

## [0.255.5](https://github.com/nanobpm/nano-workforce/compare/v0.255.4...v0.255.5) (2026-12-16)

### Bug Fixes

* **board:** anchor demand×supply report URL to the module so it resolves in the console ([#1305](https://github.com/nanobpm/nano-workforce/issues/1305)) ([285910c](https://github.com/nanobpm/nano-workforce/commit/285910c53bc942edd4355be220f07914a3da1262)), closes [#1271](https://github.com/nanobpm/nano-workforce/issues/1271)

## [0.255.4](https://github.com/nanobpm/nano-workforce/compare/v0.255.3...v0.255.4) (2026-12-16)

### Bug Fixes

* **converge:** honour a current-head accept while an agent-only thread is open ([#1287](https://github.com/nanobpm/nano-workforce/issues/1287)) ([5ba85d5](https://github.com/nanobpm/nano-workforce/commit/5ba85d5551860a7aa52e39712ebe79c5938a9433)), closes [#1179](https://github.com/nanobpm/nano-workforce/issues/1179)

## [0.255.3](https://github.com/nanobpm/nano-workforce/compare/v0.255.2...v0.255.3) (2026-12-16)

### Bug Fixes

* **convergence:** find owned native-child incidents past a full global incident page ([#1282](https://github.com/nanobpm/nano-workforce/issues/1282)) ([4389d39](https://github.com/nanobpm/nano-workforce/commit/4389d39eb8fd5d537faf17aef445a159ceb986f0)), closes [#1260](https://github.com/nanobpm/nano-workforce/issues/1260)

### Documentation

* **skills:** confirm localhost-fallback side effects; escalation opt-in per run type ([#1278](https://github.com/nanobpm/nano-workforce/issues/1278)) ([44bd688](https://github.com/nanobpm/nano-workforce/commit/44bd68808e677c97c600fbbbac3686b42f9543d5)), closes [#1225](https://github.com/nanobpm/nano-workforce/issues/1225)

## [0.255.2](https://github.com/nanobpm/nano-workforce/compare/v0.255.1...v0.255.2) (2026-12-16)

### Bug Fixes

* **overlap:** serialize per-PR body refresh so a stale refresh cannot overwrite corrected bodies ([#1281](https://github.com/nanobpm/nano-workforce/issues/1281)) ([7bba2af](https://github.com/nanobpm/nano-workforce/commit/7bba2afe715e53f66b0a155ecc29a38ea9cf9aec)), closes [#1232](https://github.com/nanobpm/nano-workforce/issues/1232)

## [0.255.1](https://github.com/nanobpm/nano-workforce/compare/v0.255.0...v0.255.1) (2026-12-16)

### Bug Fixes

* **converge-shadow:** decorrelate hash sign from bucket and harden confusion matrix ([#1275](https://github.com/nanobpm/nano-workforce/issues/1275)) ([f423adc](https://github.com/nanobpm/nano-workforce/commit/f423adc6534f93191436414539a1003ec6611bcc)), closes [#1231](https://github.com/nanobpm/nano-workforce/issues/1231)

## [0.255.0](https://github.com/nanobpm/nano-workforce/compare/v0.254.0...v0.255.0) (2026-12-16)

### Features

* **agentic:** serve loopback-only GET /agentic/mode for the gateway exemption ([#1274](https://github.com/nanobpm/nano-workforce/issues/1274)) ([ac0e4c0](https://github.com/nanobpm/nano-workforce/commit/ac0e4c0569d2edbefab0543991f3c1a35ed7d261)), closes [#1211](https://github.com/nanobpm/nano-workforce/issues/1211) [#1272](https://github.com/nanobpm/nano-workforce/issues/1272)

## [0.254.0](https://github.com/nanobpm/nano-workforce/compare/v0.253.3...v0.254.0) (2026-12-16)

### Features

* **skills:** add writing-quality and triaging-issues seed skills ([#1266](https://github.com/nanobpm/nano-workforce/issues/1266)) ([b469d6b](https://github.com/nanobpm/nano-workforce/commit/b469d6bee79e6f7a1c229195dec27c3095b40590)), closes [#659](https://github.com/nanobpm/nano-workforce/issues/659)

### Bug Fixes

* **tests:** per-file timeout unit runner, slowest-file report, targeted-test guide ([#1256](https://github.com/nanobpm/nano-workforce/issues/1256)) ([44f71a3](https://github.com/nanobpm/nano-workforce/commit/44f71a37135964a8585fb60f4476f89a8b7d07d4)), closes [#1255](https://github.com/nanobpm/nano-workforce/issues/1255)

## [0.253.3](https://github.com/nanobpm/nano-workforce/compare/v0.253.2...v0.253.3) (2026-12-16)

### Bug Fixes

* **convergence:** survive GitHub quota windows in capture-head and revive transient incidents ([#1253](https://github.com/nanobpm/nano-workforce/issues/1253)) ([87c4730](https://github.com/nanobpm/nano-workforce/commit/87c47300b855ae53aace65794681659d0ec28993)), closes [#1252](https://github.com/nanobpm/nano-workforce/issues/1252)

## [0.253.2](https://github.com/nanobpm/nano-workforce/compare/v0.253.1...v0.253.2) (2026-12-15)

### Bug Fixes

* **converge-gate:** honour nano-assessment accept on 'needs a closer look; N open issue' verdicts ([#1251](https://github.com/nanobpm/nano-workforce/issues/1251)) ([f9adcc2](https://github.com/nanobpm/nano-workforce/commit/f9adcc2e8669a7cb9ae88d2e85da85f8092a5ef8)), closes [#1205](https://github.com/nanobpm/nano-workforce/issues/1205)

## [0.253.1](https://github.com/nanobpm/nano-workforce/compare/v0.253.0...v0.253.1) (2026-12-15)

### Bug Fixes

* adopt engine-wasm 0.22 — detect open waits at event-based gateways ([#1248](https://github.com/nanobpm/nano-workforce/issues/1248)) ([d0aeb78](https://github.com/nanobpm/nano-workforce/commit/d0aeb786d17097bca534fc102068e9dacdd660e8)), closes [nano-bpm#3111](https://github.com/nanobpm/nano-bpm/issues/3111)

## [0.253.0](https://github.com/nanobpm/nano-workforce/compare/v0.252.3...v0.253.0) (2026-12-15)

### Features

* **merge:** detect overlapping in-flight PRs and serialise them ([#1137](https://github.com/nanobpm/nano-workforce/issues/1137)) ([8217822](https://github.com/nanobpm/nano-workforce/commit/82178226688db6102679b2e4cdc3bda3a17a4a08)), closes [#1134](https://github.com/nanobpm/nano-workforce/issues/1134)

## [0.252.3](https://github.com/nanobpm/nano-workforce/compare/v0.252.2...v0.252.3) (2026-12-14)

### Bug Fixes

* **feature:** escalate a skipped run whose issue is still open ([#1245](https://github.com/nanobpm/nano-workforce/issues/1245)) ([6f8ce0f](https://github.com/nanobpm/nano-workforce/commit/6f8ce0f2295a79eab6789ebe898d4b642bc60bc3)), closes [#1243](https://github.com/nanobpm/nano-workforce/issues/1243)

## [0.252.2](https://github.com/nanobpm/nano-workforce/compare/v0.252.1...v0.252.2) (2026-12-14)

### Bug Fixes

* **merge:** record merged only from GitHub ground truth; reset and self-heal falsely-merged rows ([#1227](https://github.com/nanobpm/nano-workforce/issues/1227)) ([59db116](https://github.com/nanobpm/nano-workforce/commit/59db11638592f6168f0fcddba60279fca297a53e)), closes [#1222](https://github.com/nanobpm/nano-workforce/issues/1222)

## [0.252.1](https://github.com/nanobpm/nano-workforce/compare/v0.252.0...v0.252.1) (2026-12-14)

### Bug Fixes

* **merge:** retry transient enqueue-comment failures and report the reason ([#1240](https://github.com/nanobpm/nano-workforce/issues/1240)) ([c1da879](https://github.com/nanobpm/nano-workforce/commit/c1da8791d112ed84c1c56b74cbf033ffa13976b8)), closes [#1239](https://github.com/nanobpm/nano-workforce/issues/1239)

## [0.252.0](https://github.com/nanobpm/nano-workforce/compare/v0.251.0...v0.252.0) (2026-12-14)

### Features

* **assessment:** carry an accepted closer-look assessment across merge-only heads ([#1217](https://github.com/nanobpm/nano-workforce/issues/1217)) ([6bd3db6](https://github.com/nanobpm/nano-workforce/commit/6bd3db6f718e9d074bff92bf90aed245ec52a544)), closes [#1052](https://github.com/nanobpm/nano-workforce/issues/1052)

## [0.251.0](https://github.com/nanobpm/nano-workforce/compare/v0.250.0...v0.251.0) (2026-12-14)

### Features

* **poller:** detect open PRs with no convergence loop and offer Adopt ([#1228](https://github.com/nanobpm/nano-workforce/issues/1228)) ([41d8ea9](https://github.com/nanobpm/nano-workforce/commit/41d8ea9a669daf6cbde74704cd0bfd7caa9247a1)), closes [#1223](https://github.com/nanobpm/nano-workforce/issues/1223)

## [0.250.0](https://github.com/nanobpm/nano-workforce/compare/v0.249.0...v0.250.0) (2026-12-14)

### Features

* **inbox:** open repeatable escalation/decision tasks with blank inputs ([#919](https://github.com/nanobpm/nano-workforce/issues/919)) ([c6455a0](https://github.com/nanobpm/nano-workforce/commit/c6455a0018324b9dd39171d336b80d29f29df0ea)), closes [nano-ide#603](https://github.com/nanobpm/nano-ide/issues/603) [#915](https://github.com/nanobpm/nano-workforce/issues/915)
* **labelling:** daily opt-in issue labelling with propose-then-apply validation ([#1226](https://github.com/nanobpm/nano-workforce/issues/1226)) ([f9f8eb4](https://github.com/nanobpm/nano-workforce/commit/f9f8eb475ff173f5cb9f4c48c895cac3c18e25de)), closes [#896](https://github.com/nanobpm/nano-workforce/issues/896)

## [0.249.0](https://github.com/nanobpm/nano-workforce/compare/v0.248.2...v0.249.0) (2026-12-14)

### Features

* **converge:** shadow-score the converge gate to gather calibration data ([#1218](https://github.com/nanobpm/nano-workforce/issues/1218)) ([a4b918f](https://github.com/nanobpm/nano-workforce/commit/a4b918ff99ea849e37c97b06c73195f8703b22c1)), closes [#811](https://github.com/nanobpm/nano-workforce/issues/811)

## [0.248.2](https://github.com/nanobpm/nano-workforce/compare/v0.248.1...v0.248.2) (2026-12-14)

### Bug Fixes

* **merge:** stop false Mergify enqueue escalations and extend the landing wait while queued ([#1220](https://github.com/nanobpm/nano-workforce/issues/1220)) ([db0a749](https://github.com/nanobpm/nano-workforce/commit/db0a749b108b7071dcee4bac405731facbe2e30d)), closes [#1216](https://github.com/nanobpm/nano-workforce/issues/1216)
* **merge:** verify MERGED before terminal merged; add orphan-PR sweep ([#1224](https://github.com/nanobpm/nano-workforce/issues/1224)) ([543093c](https://github.com/nanobpm/nano-workforce/commit/543093c7eec46eb1f27863ab989eaa45c0afe716)), closes [#1221](https://github.com/nanobpm/nano-workforce/issues/1221)

## [0.248.1](https://github.com/nanobpm/nano-workforce/compare/v0.248.0...v0.248.1) (2026-12-14)

### Bug Fixes

* **cockpit:** follow an active task's live worker from the Transcript link ([#949](https://github.com/nanobpm/nano-workforce/issues/949)) ([97384e3](https://github.com/nanobpm/nano-workforce/commit/97384e3293248e97a661c5d5d113b112caa585c4)), closes [#948](https://github.com/nanobpm/nano-workforce/issues/948) [#544](https://github.com/nanobpm/nano-workforce/issues/544) [#948](https://github.com/nanobpm/nano-workforce/issues/948)

## [0.248.0](https://github.com/nanobpm/nano-workforce/compare/v0.247.3...v0.248.0) (2026-12-14)

### Features

* **skills:** add an HTTP-only operator skill for agents without MCP ([#906](https://github.com/nanobpm/nano-workforce/issues/906)) ([fbe2cfc](https://github.com/nanobpm/nano-workforce/commit/fbe2cfcb698be4689858e378db0dd70fcef4337b)), closes [#904](https://github.com/nanobpm/nano-workforce/issues/904)

### Bug Fixes

* **merge-loop:** bound pending required checks by time, reset stall budget on head change ([#1219](https://github.com/nanobpm/nano-workforce/issues/1219)) ([c052f61](https://github.com/nanobpm/nano-workforce/commit/c052f61a5a8fcd6184161cbc7f4b9ef5384291b4)), closes [#1215](https://github.com/nanobpm/nano-workforce/issues/1215)

## [0.247.3](https://github.com/nanobpm/nano-workforce/compare/v0.247.2...v0.247.3) (2026-12-14)

### Bug Fixes

* **merge-loop:** route conflict-escalation answers to the rebase agent ([#1214](https://github.com/nanobpm/nano-workforce/issues/1214)) ([2a2ac91](https://github.com/nanobpm/nano-workforce/commit/2a2ac912ecf373ac5f340cdaabea3abac9c459f8)), closes [#1213](https://github.com/nanobpm/nano-workforce/issues/1213)

## [0.247.2](https://github.com/nanobpm/nano-workforce/compare/v0.247.1...v0.247.2) (2026-12-14)

### Bug Fixes

* **security:** bind the app to loopback by default; refuse a wide LOCAL agentic bind ([#1212](https://github.com/nanobpm/nano-workforce/issues/1212)) ([4e7f8d1](https://github.com/nanobpm/nano-workforce/commit/4e7f8d11466faf22848731c1e1b7a72bf30894ce)), closes [#1206](https://github.com/nanobpm/nano-workforce/issues/1206) [pre-nano-bpm#2923](https://github.com/nanobpm/pre-nano-bpm/issues/2923)

## [0.247.1](https://github.com/nanobpm/nano-workforce/compare/v0.247.0...v0.247.1) (2026-12-13)

### Bug Fixes

* **escalations:** reflect engine open set in listEscalations at read time ([#1209](https://github.com/nanobpm/nano-workforce/issues/1209)) ([9d952aa](https://github.com/nanobpm/nano-workforce/commit/9d952aae2c8dff891c0db7ee34f3bfd9cf1802fe)), closes [#1207](https://github.com/nanobpm/nano-workforce/issues/1207)

## [0.247.0](https://github.com/nanobpm/nano-workforce/compare/v0.246.1...v0.247.0) (2026-12-12)

### Features

* nanobpm/nano-workforce[#1079](https://github.com/nanobpm/nano-workforce/issues/1079) issue-1079 (recovered delivery) ([#1203](https://github.com/nanobpm/nano-workforce/issues/1203)) ([87b86b7](https://github.com/nanobpm/nano-workforce/commit/87b86b78c1aac8eb0eac343500d4c394ccbd766e))

## [0.246.1](https://github.com/nanobpm/nano-workforce/compare/v0.246.0...v0.246.1) (2026-12-11)

### Bug Fixes

* **deps:** adopt @nanobpm/urban 0.102.0 and urban-testkit 1.8.11 ([#1190](https://github.com/nanobpm/nano-workforce/issues/1190)) ([e44ed02](https://github.com/nanobpm/nano-workforce/commit/e44ed0289fe881db3c409dc044eb2c42ba8dc3de))

## [0.246.0](https://github.com/nanobpm/nano-workforce/compare/v0.245.2...v0.246.0) (2026-12-11)

### Features

* **agents:** commit-don't-push prompt contract; auto-resolve false GitHub-auth escalations ([#1195](https://github.com/nanobpm/nano-workforce/issues/1195)) ([1772af7](https://github.com/nanobpm/nano-workforce/commit/1772af788510b3e3b7c79a5a5e38d8629d1a3a23)), closes [#1193](https://github.com/nanobpm/nano-workforce/issues/1193)

## [0.245.2](https://github.com/nanobpm/nano-workforce/compare/v0.245.1...v0.245.2) (2026-12-11)

### Bug Fixes

* resolve the engine address from the hosting engine, never pin the default ([#1200](https://github.com/nanobpm/nano-workforce/issues/1200)) ([7efc657](https://github.com/nanobpm/nano-workforce/commit/7efc657a37b1b24ef516bcbb24eb4d7e22751cf5)), closes [#1197](https://github.com/nanobpm/nano-workforce/issues/1197)

## [0.245.1](https://github.com/nanobpm/nano-workforce/compare/v0.245.0...v0.245.1) (2026-12-11)

### Bug Fixes

* **escalations:** find completable tasks beyond the engine's first 100-task page ([#1196](https://github.com/nanobpm/nano-workforce/issues/1196)) ([0fc39d2](https://github.com/nanobpm/nano-workforce/commit/0fc39d2419c2c6ee12e7e662c7eee16244e918da)), closes [#1194](https://github.com/nanobpm/nano-workforce/issues/1194)

## [0.245.0](https://github.com/nanobpm/nano-workforce/compare/v0.244.0...v0.245.0) (2026-12-08)

### Features

* **velocity:** display merged-per-day velocity as a line chart ([#1188](https://github.com/nanobpm/nano-workforce/issues/1188)) ([900b6d3](https://github.com/nanobpm/nano-workforce/commit/900b6d345ba12dbb0e4de3e7e3ce5f137c5e525d)), closes [#1187](https://github.com/nanobpm/nano-workforce/issues/1187)

## [0.244.0](https://github.com/nanobpm/nano-workforce/compare/v0.243.0...v0.244.0) (2026-12-08)

### Features

* **converge-gate:** back off and retry transient GitHub read failures instead of escalating ([#1184](https://github.com/nanobpm/nano-workforce/issues/1184)) ([b6ab2b6](https://github.com/nanobpm/nano-workforce/commit/b6ab2b6ac9f15cc752324747e85a1a031b02b37b)), closes [#1183](https://github.com/nanobpm/nano-workforce/issues/1183)

## [0.243.0](https://github.com/nanobpm/nano-workforce/compare/v0.242.6...v0.243.0) (2026-12-08)

### Features

* **operator:** list open intermittent-test issues per watched repo ([#1185](https://github.com/nanobpm/nano-workforce/issues/1185)) ([1d9d50d](https://github.com/nanobpm/nano-workforce/commit/1d9d50dc4e692c70a7015a2b15f3be584208cafd)), closes [#1182](https://github.com/nanobpm/nano-workforce/issues/1182)

## [0.242.6](https://github.com/nanobpm/nano-workforce/compare/v0.242.5...v0.242.6) (2026-12-07)

### Bug Fixes

* **deps:** adopt @nanobpm/urban-testkit ^1.8.8 (urban ^0.101.1, workflow ^0.20.0 already latest) ([#1181](https://github.com/nanobpm/nano-workforce/issues/1181)) ([05b1dd9](https://github.com/nanobpm/nano-workforce/commit/05b1dd9d066cef86ab6340d8abb396f392e55cfa))

## [0.242.5](https://github.com/nanobpm/nano-workforce/compare/v0.242.4...v0.242.5) (2026-12-07)

### Bug Fixes

* **converge:** escalate a thread-less 'Needs a closer look' once per head, with no agent fix rounds ([#1177](https://github.com/nanobpm/nano-workforce/issues/1177)) ([bc4e3c4](https://github.com/nanobpm/nano-workforce/commit/bc4e3c454abb63d51b04d0d4f4ef511857c7987f)), closes [#1176](https://github.com/nanobpm/nano-workforce/issues/1176)

## [0.242.4](https://github.com/nanobpm/nano-workforce/compare/v0.242.3...v0.242.4) (2026-12-07)

### Bug Fixes

* suffix generated agent branches with the run key and always pass --head to gh pr create ([#1178](https://github.com/nanobpm/nano-workforce/issues/1178)) ([118cc2f](https://github.com/nanobpm/nano-workforce/commit/118cc2fdc12cedd008ce7e67b33c0fa52059011e)), closes [#1175](https://github.com/nanobpm/nano-workforce/issues/1175) [#1175](https://github.com/nanobpm/nano-workforce/issues/1175)

## [0.242.3](https://github.com/nanobpm/nano-workforce/compare/v0.242.2...v0.242.3) (2026-12-07)

### Bug Fixes

* **converge:** never count agent-authored comments as operator feedback ([#1173](https://github.com/nanobpm/nano-workforce/issues/1173)) ([d8e0385](https://github.com/nanobpm/nano-workforce/commit/d8e0385aafe5cf3de642496af3a89b64fc4ae5e7)), closes [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156) [#1156](https://github.com/nanobpm/nano-workforce/issues/1156)

## [0.242.2](https://github.com/nanobpm/nano-workforce/compare/v0.242.1...v0.242.2) (2026-12-07)

### Bug Fixes

* **prompts:** name the fence check by one exact command (node "$NANO_FENCE_CHECK") ([#1171](https://github.com/nanobpm/nano-workforce/issues/1171)) ([a3c7322](https://github.com/nanobpm/nano-workforce/commit/a3c73225b28cd3ad82187de9106b6536283f28e9)), closes [#1170](https://github.com/nanobpm/nano-workforce/issues/1170)

## [0.242.1](https://github.com/nanobpm/nano-workforce/compare/v0.242.0...v0.242.1) (2026-12-05)

### Bug Fixes

* **merge:** confirm the Mergify enqueue and escalate when it is not acknowledged ([#1166](https://github.com/nanobpm/nano-workforce/issues/1166)) ([ac37c36](https://github.com/nanobpm/nano-workforce/commit/ac37c3671580bcfc6c60698fba6c90b075a73fec)), closes [#1165](https://github.com/nanobpm/nano-workforce/issues/1165)

## [0.242.0](https://github.com/nanobpm/nano-workforce/compare/v0.241.0...v0.242.0) (2026-12-03)

### Features

* **triage:** issue-triage process with completeness decision and narrated before-video ([#1158](https://github.com/nanobpm/nano-workforce/issues/1158)) ([21551c1](https://github.com/nanobpm/nano-workforce/commit/21551c1a35cb6c6f029da667864c02b5ede66e8b)), closes [#1157](https://github.com/nanobpm/nano-workforce/issues/1157)

## [0.241.0](https://github.com/nanobpm/nano-workforce/compare/v0.240.1...v0.241.0) (2026-12-03)

### Features

* per-run agent SLA override (agentSlaTimeout + size label) ([#1163](https://github.com/nanobpm/nano-workforce/issues/1163)) ([9812838](https://github.com/nanobpm/nano-workforce/commit/9812838a5337da68f7917181dde98b41d95ab39e)), closes [#1160](https://github.com/nanobpm/nano-workforce/issues/1160) [#1159](https://github.com/nanobpm/nano-workforce/issues/1159)

## [0.240.1](https://github.com/nanobpm/nano-workforce/compare/v0.240.0...v0.240.1) (2026-12-03)

### Bug Fixes

* **sla:** measure the implement-cell agent SLA from job activation ([#1162](https://github.com/nanobpm/nano-workforce/issues/1162)) ([5396366](https://github.com/nanobpm/nano-workforce/commit/5396366e16c36dcc3568476f485205e117c431b3)), closes [#1159](https://github.com/nanobpm/nano-workforce/issues/1159) [#1161](https://github.com/nanobpm/nano-workforce/issues/1161)

## [0.240.0](https://github.com/nanobpm/nano-workforce/compare/v0.239.0...v0.240.0) (2026-12-01)

### Features

* **overview:** filter by status and bulk-dismiss selected rows ([#1152](https://github.com/nanobpm/nano-workforce/issues/1152)) ([7d03f58](https://github.com/nanobpm/nano-workforce/commit/7d03f58ed0869932b288e87c73a6f0c3965a2107)), closes [#1151](https://github.com/nanobpm/nano-workforce/issues/1151)

## [0.239.0](https://github.com/nanobpm/nano-workforce/compare/v0.238.1...v0.239.0) (2026-12-01)

### Features

* **converge:** answer a 'Needs a closer look' verdict with an agent round and one re-review before escalating ([#1146](https://github.com/nanobpm/nano-workforce/issues/1146)) ([f754d82](https://github.com/nanobpm/nano-workforce/commit/f754d825d3e1f7127117fa0919342c7cdb8facd2)), closes [#1145](https://github.com/nanobpm/nano-workforce/issues/1145)
* **readiness:** park implement dispatch until readiness probes/dependencies are met ([#1150](https://github.com/nanobpm/nano-workforce/issues/1150)) ([7b5583e](https://github.com/nanobpm/nano-workforce/commit/7b5583eff637bc01d0286fbecc5ac3074f7331df)), closes [#1147](https://github.com/nanobpm/nano-workforce/issues/1147)

### Bug Fixes

* **build:** allow the bpmn-auto-layout tarball dep so a fresh npm ci works ([#1149](https://github.com/nanobpm/nano-workforce/issues/1149)) ([ce600f3](https://github.com/nanobpm/nano-workforce/commit/ce600f327bf268622161c364a0652892c7de1f8e)), closes [#1148](https://github.com/nanobpm/nano-workforce/issues/1148)

## [0.238.1](https://github.com/nanobpm/nano-workforce/compare/v0.238.0...v0.238.1) (2026-12-01)

### Bug Fixes

* **implement-cell:** key recovery ownership evidence by repo and attribute the child's own issue ([#1144](https://github.com/nanobpm/nano-workforce/issues/1144)) ([f64a559](https://github.com/nanobpm/nano-workforce/commit/f64a55960d9eb05c5a5ac49b25c3f685397e2363)), closes [#1143](https://github.com/nanobpm/nano-workforce/issues/1143)

## [0.238.0](https://github.com/nanobpm/nano-workforce/compare/v0.237.2...v0.238.0) (2026-12-01)

### Features

* **converge:** opt-in auto-accept of residual review findings after N rounds ([#1135](https://github.com/nanobpm/nano-workforce/issues/1135)) ([3f44bbc](https://github.com/nanobpm/nano-workforce/commit/3f44bbcbce19d09a55c45bd12874d82ae17a438b)), closes [#1133](https://github.com/nanobpm/nano-workforce/issues/1133) [#1133](https://github.com/nanobpm/nano-workforce/issues/1133) [#1133](https://github.com/nanobpm/nano-workforce/issues/1133)

### Bug Fixes

* **implement-cell:** adopt a pushed slice branch instead of re-running or escalating ([#1142](https://github.com/nanobpm/nano-workforce/issues/1142)) ([03c1811](https://github.com/nanobpm/nano-workforce/commit/03c18110a29e790574721133ba629c8fb8b885fe)), closes [#1138](https://github.com/nanobpm/nano-workforce/issues/1138)

## [0.237.2](https://github.com/nanobpm/nano-workforce/compare/v0.237.1...v0.237.2) (2026-11-30)

### Bug Fixes

* **merge-loop:** act on a fix: answer at wait-merge-answer even when checks are hung ([#1130](https://github.com/nanobpm/nano-workforce/issues/1130)) ([0ccfd53](https://github.com/nanobpm/nano-workforce/commit/0ccfd53aaf0d3ef2ee6823efbe6d1ad80cba4683)), closes [#1129](https://github.com/nanobpm/nano-workforce/issues/1129)

## [0.237.1](https://github.com/nanobpm/nano-workforce/compare/v0.237.0...v0.237.1) (2026-11-29)

### Bug Fixes

* **engine-auth:** count caller deadline expiries toward the capped auth backoff ([#1128](https://github.com/nanobpm/nano-workforce/issues/1128)) ([8260f8c](https://github.com/nanobpm/nano-workforce/commit/8260f8c08bfdfe34754110f8a22423d6c72276ec)), closes [#1122](https://github.com/nanobpm/nano-workforce/issues/1122) [#1127](https://github.com/nanobpm/nano-workforce/issues/1127)

## [0.237.0](https://github.com/nanobpm/nano-workforce/compare/v0.236.5...v0.237.0) (2026-11-29)

### Features

* **engine:** authenticate every engine call from one auth source (Basic/OAuth/bearer) ([#1126](https://github.com/nanobpm/nano-workforce/issues/1126)) ([9bb6741](https://github.com/nanobpm/nano-workforce/commit/9bb67410f6047f97d23b84554945c83864be418e)), closes [#1122](https://github.com/nanobpm/nano-workforce/issues/1122)

## [0.236.5](https://github.com/nanobpm/nano-workforce/compare/v0.236.4...v0.236.5) (2026-11-29)

### Bug Fixes

* **github:** require gh >= 2.48 and surface transport errors in the converge gate ([#1124](https://github.com/nanobpm/nano-workforce/issues/1124)) ([73b070a](https://github.com/nanobpm/nano-workforce/commit/73b070aa3c5ce3b120bc3ef6fdf2bffabf39e016)), closes [#1123](https://github.com/nanobpm/nano-workforce/issues/1123)

## [0.236.4](https://github.com/nanobpm/nano-workforce/compare/v0.236.3...v0.236.4) (2026-11-29)

### Bug Fixes

* **converge:** re-derive the PR-review workspace envelope every round ([#1120](https://github.com/nanobpm/nano-workforce/issues/1120)) ([255b59e](https://github.com/nanobpm/nano-workforce/commit/255b59ec60de10f782480de76a5966456299e200)), closes [#1118](https://github.com/nanobpm/nano-workforce/issues/1118) [#1118](https://github.com/nanobpm/nano-workforce/issues/1118) [#1118](https://github.com/nanobpm/nano-workforce/issues/1118)

## [0.236.3](https://github.com/nanobpm/nano-workforce/compare/v0.236.2...v0.236.3) (2026-11-29)

### Bug Fixes

* **abandon:** an uncorroborated fence-check exit 1 is inconclusive, not cancelled ([#1121](https://github.com/nanobpm/nano-workforce/issues/1121)) ([a456b28](https://github.com/nanobpm/nano-workforce/commit/a456b28fa50abea0b6a3fc80548d3f87873aab67)), closes [camunda/camunda-8-js-sdk#918](https://github.com/camunda/camunda-8-js-sdk/issues/918) [#1119](https://github.com/nanobpm/nano-workforce/issues/1119)
* **delivery-graph:** re-dispatch relaunches a run whose instance already ended ([#1112](https://github.com/nanobpm/nano-workforce/issues/1112)) ([4b2505c](https://github.com/nanobpm/nano-workforce/commit/4b2505caddbddb2dae98bbf6a5dbacd8f957eb2f)), closes [#1111](https://github.com/nanobpm/nano-workforce/issues/1111)

## [0.236.2](https://github.com/nanobpm/nano-workforce/compare/v0.236.1...v0.236.2) (2026-11-28)

### Bug Fixes

* **deps:** adopt @nanobpm/urban ^0.101.1 and urban-testkit ^1.8.5 ([#1117](https://github.com/nanobpm/nano-workforce/issues/1117)) ([8b508be](https://github.com/nanobpm/nano-workforce/commit/8b508be3a25de7664e77d2adc3afd95b72950324))

## [0.236.1](https://github.com/nanobpm/nano-workforce/compare/v0.236.0...v0.236.1) (2026-11-27)

### Documentation

* run Nano Workforce on Camunda 8.10 via c8run ([#1107](https://github.com/nanobpm/nano-workforce/issues/1107)) ([c657b3a](https://github.com/nanobpm/nano-workforce/commit/c657b3a5f04be9006c64e156352ca5009ac28ffd)), closes [#1106](https://github.com/nanobpm/nano-workforce/issues/1106)

## [0.236.0](https://github.com/nanobpm/nano-workforce/compare/v0.235.0...v0.236.0) (2026-11-26)

### Features

* **converge:** close only on full delivery; record who answered a scope escalation ([#1109](https://github.com/nanobpm/nano-workforce/issues/1109)) ([947ac78](https://github.com/nanobpm/nano-workforce/commit/947ac783839c8c94a3a5d9f442097251d3c37233)), closes [#1108](https://github.com/nanobpm/nano-workforce/issues/1108)

## [0.235.0](https://github.com/nanobpm/nano-workforce/compare/v0.234.0...v0.235.0) (2026-11-25)

### Features

* **friction:** capture self-reported friction from compiled delivery-graph agent cells ([#1105](https://github.com/nanobpm/nano-workforce/issues/1105)) ([27637df](https://github.com/nanobpm/nano-workforce/commit/27637dfe8a67d571abf28a0f02dff8548fedf42e)), closes [#1104](https://github.com/nanobpm/nano-workforce/issues/1104)

## [0.234.0](https://github.com/nanobpm/nano-workforce/compare/v0.233.0...v0.234.0) (2026-11-25)

### Features

* **friction:** agents self-report friction in their result; sweep ingests it as a signal ([#1103](https://github.com/nanobpm/nano-workforce/issues/1103)) ([a6c12ef](https://github.com/nanobpm/nano-workforce/commit/a6c12ef22d78fce079f93c0d2a7e137fe0ebbd0c)), closes [#1101](https://github.com/nanobpm/nano-workforce/issues/1101)

## [0.233.0](https://github.com/nanobpm/nano-workforce/compare/v0.232.0...v0.233.0) (2026-11-25)

### Features

* **friction:** make the friction sweep opt-in and poller-driven ([#1102](https://github.com/nanobpm/nano-workforce/issues/1102)) ([b9382a6](https://github.com/nanobpm/nano-workforce/commit/b9382a6ef02ec9c09462dae90dde7454ee756b96)), closes [#1100](https://github.com/nanobpm/nano-workforce/issues/1100)

## [0.232.0](https://github.com/nanobpm/nano-workforce/compare/v0.231.0...v0.232.0) (2026-11-25)

### Features

* **friction:** read run history in all commit statuses with paging ([#1098](https://github.com/nanobpm/nano-workforce/issues/1098)) ([b09fbd3](https://github.com/nanobpm/nano-workforce/commit/b09fbd385449c84afccb41d271c812dd107afccf)), closes [#1095](https://github.com/nanobpm/nano-workforce/issues/1095)

## [0.231.0](https://github.com/nanobpm/nano-workforce/compare/v0.230.0...v0.231.0) (2026-11-25)

### Features

* **api:** wait for a run to reach a state (long-poll GET /run/wait) ([#1091](https://github.com/nanobpm/nano-workforce/issues/1091)) ([0b4a607](https://github.com/nanobpm/nano-workforce/commit/0b4a6077e3dd812e480c4f3f0cee7f9bd3e797b1)), closes [#1057](https://github.com/nanobpm/nano-workforce/issues/1057) [nano-ide#633](https://github.com/nanobpm/nano-ide/issues/633)

## [0.230.0](https://github.com/nanobpm/nano-workforce/compare/v0.229.4...v0.230.0) (2026-11-25)

### Features

* **friction:** 12-hourly agent friction sweep filing findings to jwulf/friction ([#1074](https://github.com/nanobpm/nano-workforce/issues/1074)) ([3decf0f](https://github.com/nanobpm/nano-workforce/commit/3decf0fd27a68b83cfa2769135da7562164a2fc3)), closes [#1073](https://github.com/nanobpm/nano-workforce/issues/1073) [#1075](https://github.com/nanobpm/nano-workforce/issues/1075) [#1076](https://github.com/nanobpm/nano-workforce/issues/1076) [#1077](https://github.com/nanobpm/nano-workforce/issues/1077) [#1078](https://github.com/nanobpm/nano-workforce/issues/1078) [#1095](https://github.com/nanobpm/nano-workforce/issues/1095)

## [0.229.4](https://github.com/nanobpm/nano-workforce/compare/v0.229.3...v0.229.4) (2026-11-24)

### Bug Fixes

* **runs:** reconcile missing PR rows so epics and features reach a terminal state ([#1093](https://github.com/nanobpm/nano-workforce/issues/1093)) ([9cd832d](https://github.com/nanobpm/nano-workforce/commit/9cd832d9bc95144bb1068c94ec3a90c4aa1440d1)), closes [#1089](https://github.com/nanobpm/nano-workforce/issues/1089)

## [0.229.3](https://github.com/nanobpm/nano-workforce/compare/v0.229.2...v0.229.3) (2026-11-24)

### Bug Fixes

* **feature:** surface a blocked run's question/summary and make blocked+question answerable ([#1094](https://github.com/nanobpm/nano-workforce/issues/1094)) ([f10c97d](https://github.com/nanobpm/nano-workforce/commit/f10c97db9067390b68fc1206ecf5d7dc16b8ebb7)), closes [#1081](https://github.com/nanobpm/nano-workforce/issues/1081) [#1081](https://github.com/nanobpm/nano-workforce/issues/1081) [#1081](https://github.com/nanobpm/nano-workforce/issues/1081)

## [0.229.2](https://github.com/nanobpm/nano-workforce/compare/v0.229.1...v0.229.2) (2026-11-24)

### Bug Fixes

* **loops:** persist maxRounds across handoffs and re-enroll ([#1092](https://github.com/nanobpm/nano-workforce/issues/1092)) ([5a1315f](https://github.com/nanobpm/nano-workforce/commit/5a1315fcb4c197aa36fcde046b3000c2d4da04bf)), closes [#1088](https://github.com/nanobpm/nano-workforce/issues/1088)

## [0.229.1](https://github.com/nanobpm/nano-workforce/compare/v0.229.0...v0.229.1) (2026-11-24)

### Bug Fixes

* **agents:** never block on all CI checks via bare gh pr checks --watch ([#1090](https://github.com/nanobpm/nano-workforce/issues/1090)) ([184249b](https://github.com/nanobpm/nano-workforce/commit/184249b30a67897380e4aed24b67f8ebafd00b12)), closes [#1087](https://github.com/nanobpm/nano-workforce/issues/1087)

## [0.229.0](https://github.com/nanobpm/nano-workforce/compare/v0.228.0...v0.229.0) (2026-11-24)

### Features

* **api:** look up one run by key at any stage (GET /runs/{key}) ([#1069](https://github.com/nanobpm/nano-workforce/issues/1069)) ([f24d1f6](https://github.com/nanobpm/nano-workforce/commit/f24d1f69d1f1c152ea9c61dab4fa5a0a347c6559)), closes [#1054](https://github.com/nanobpm/nano-workforce/issues/1054)

## [0.228.0](https://github.com/nanobpm/nano-workforce/compare/v0.227.0...v0.228.0) (2026-11-24)

### Features

* **delivery-graph:** allow parallel joins and nested splits inside a conditional branch ([#1084](https://github.com/nanobpm/nano-workforce/issues/1084)) ([c7144cb](https://github.com/nanobpm/nano-workforce/commit/c7144cbb792a6f92589ff46d0442f23fa82d3347)), closes [#1083](https://github.com/nanobpm/nano-workforce/issues/1083)

## [0.227.0](https://github.com/nanobpm/nano-workforce/compare/v0.226.1...v0.227.0) (2026-11-24)

### Features

* **delivery-graph:** per-node progress for a running graph ([#1066](https://github.com/nanobpm/nano-workforce/issues/1066)) ([fc4fb2f](https://github.com/nanobpm/nano-workforce/commit/fc4fb2f0d242e5e8b449d3e5d536c91881a6e708)), closes [#1055](https://github.com/nanobpm/nano-workforce/issues/1055) [#1065](https://github.com/nanobpm/nano-workforce/issues/1065) [#1055](https://github.com/nanobpm/nano-workforce/issues/1055) [#1055](https://github.com/nanobpm/nano-workforce/issues/1055) [#1055](https://github.com/nanobpm/nano-workforce/issues/1055) [#1055](https://github.com/nanobpm/nano-workforce/issues/1055)

## [0.226.1](https://github.com/nanobpm/nano-workforce/compare/v0.226.0...v0.226.1) (2026-11-24)

### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.100.0 ([#1051](https://github.com/nanobpm/nano-workforce/issues/1051)) ([98a73ee](https://github.com/nanobpm/nano-workforce/commit/98a73eeb59571b985ec3acf5fd5fb7e0e84d239e)), closes [nano-ide#625](https://github.com/nanobpm/nano-ide/issues/625)

## [0.226.0](https://github.com/nanobpm/nano-workforce/compare/v0.225.0...v0.226.0) (2026-11-24)

### Features

* **api:** server-side filters on /status and /escalations ([#1064](https://github.com/nanobpm/nano-workforce/issues/1064)) ([d83485a](https://github.com/nanobpm/nano-workforce/commit/d83485ad6cf4de24ca45005230f4e7b7cc60f540)), closes [#1060](https://github.com/nanobpm/nano-workforce/issues/1060) [#1060](https://github.com/nanobpm/nano-workforce/issues/1060)

## [0.225.0](https://github.com/nanobpm/nano-workforce/compare/v0.224.0...v0.225.0) (2026-11-24)

### Features

* **api:** echo the run's effective settings in start responses ([#1072](https://github.com/nanobpm/nano-workforce/issues/1072)) ([d65498b](https://github.com/nanobpm/nano-workforce/commit/d65498b4a1baf6c07b3e31e7ead6c0be9206308f)), closes [#1059](https://github.com/nanobpm/nano-workforce/issues/1059)

## [0.224.0](https://github.com/nanobpm/nano-workforce/compare/v0.223.8...v0.224.0) (2026-11-24)

### Features

* **sequence:** gate a sequence on several PRs/issues (after list) ([#1070](https://github.com/nanobpm/nano-workforce/issues/1070)) ([a5c528a](https://github.com/nanobpm/nano-workforce/commit/a5c528aaaeccdcd2f430a5461fd518fa9719efb4)), closes [#1056](https://github.com/nanobpm/nano-workforce/issues/1056)

## [0.223.8](https://github.com/nanobpm/nano-workforce/compare/v0.223.7...v0.223.8) (2026-11-24)

### Code Refactoring

* **implement-cell:** drop keyless-opened wave/record guards made redundant by the pr output mapping ([#1068](https://github.com/nanobpm/nano-workforce/issues/1068)) ([bf9cd97](https://github.com/nanobpm/nano-workforce/commit/bf9cd97c156f62417561e50d8f7eafa13859efda)), closes [#1067](https://github.com/nanobpm/nano-workforce/issues/1067)

## [0.223.7](https://github.com/nanobpm/nano-workforce/compare/v0.223.6...v0.223.7) (2026-11-24)

### Documentation

* **api:** document start/feature autoMerge-implies-converge flag table ([#1063](https://github.com/nanobpm/nano-workforce/issues/1063)) ([99a3f2c](https://github.com/nanobpm/nano-workforce/commit/99a3f2c4cfb8a507c95800adef0947f7398253f3)), closes [#1058](https://github.com/nanobpm/nano-workforce/issues/1058)

## [0.223.6](https://github.com/nanobpm/nano-workforce/compare/v0.223.5...v0.223.6) (2026-11-24)

### Build System

* **deps:** pin @nanobpm/engine-wasm exactly so every engine release runs CI ([#1050](https://github.com/nanobpm/nano-workforce/issues/1050)) ([2699746](https://github.com/nanobpm/nano-workforce/commit/269974638fde241961be1a90ae517044c81731c2)), closes [#1049](https://github.com/nanobpm/nano-workforce/issues/1049) [nano-bpm#1871](https://github.com/nanobpm/nano-bpm/issues/1871)

## [0.223.5](https://github.com/nanobpm/nano-workforce/compare/v0.223.4...v0.223.5) (2026-11-24)

### Bug Fixes

* **merge:** record at most one merged audit row per PR ([#1048](https://github.com/nanobpm/nano-workforce/issues/1048)) ([1042542](https://github.com/nanobpm/nano-workforce/commit/1042542ac0ad494ad87f2f5ea0e19f69a016ed5b)), closes [#1047](https://github.com/nanobpm/nano-workforce/issues/1047)

## [0.223.4](https://github.com/nanobpm/nano-workforce/compare/v0.223.3...v0.223.4) (2026-11-23)

### Bug Fixes

* **models:** pass result variables through output mappings under Zeebe scope semantics ([#1046](https://github.com/nanobpm/nano-workforce/issues/1046)) ([57d46f0](https://github.com/nanobpm/nano-workforce/commit/57d46f05fba65c4d402cf88e3c87acb6f1e22276)), closes [#1045](https://github.com/nanobpm/nano-workforce/issues/1045) [#1045](https://github.com/nanobpm/nano-workforce/issues/1045)

## [0.223.3](https://github.com/nanobpm/nano-workforce/compare/v0.223.2...v0.223.3) (2026-11-23)

### Bug Fixes

* **merge:** request a head-current review when the head moves after approval ([#1044](https://github.com/nanobpm/nano-workforce/issues/1044)) ([631b2fe](https://github.com/nanobpm/nano-workforce/commit/631b2fe5fc7b1055e8a2060980a58e5d93883812)), closes [#1043](https://github.com/nanobpm/nano-workforce/issues/1043) [#1043](https://github.com/nanobpm/nano-workforce/issues/1043) [#1043](https://github.com/nanobpm/nano-workforce/issues/1043) [#1043](https://github.com/nanobpm/nano-workforce/issues/1043) [#1043](https://github.com/nanobpm/nano-workforce/issues/1043) [#1043](https://github.com/nanobpm/nano-workforce/issues/1043)

## [0.223.2](https://github.com/nanobpm/nano-workforce/compare/v0.223.1...v0.223.2) (2026-11-23)

### Bug Fixes

* **merge:** route a 'Needs a closer look' verdict to one human assessment ([#1038](https://github.com/nanobpm/nano-workforce/issues/1038)) ([7a34de4](https://github.com/nanobpm/nano-workforce/commit/7a34de499e2d391db8e9f66107bd4814943df7a2)), closes [#1037](https://github.com/nanobpm/nano-workforce/issues/1037)

## [0.223.1](https://github.com/nanobpm/nano-workforce/compare/v0.223.0...v0.223.1) (2026-11-23)

### Bug Fixes

* **feature:** autoMerge/humanApproval imply converge instead of being silently dropped ([#1042](https://github.com/nanobpm/nano-workforce/issues/1042)) ([a0dcc47](https://github.com/nanobpm/nano-workforce/commit/a0dcc47a0580cc7dc4f5eb7536c3ae1330b6ccc2)), closes [#1041](https://github.com/nanobpm/nano-workforce/issues/1041)

## [0.223.0](https://github.com/nanobpm/nano-workforce/compare/v0.222.6...v0.223.0) (2026-11-23)

### Features

* **converge:** treat trusted human PR review bodies as operator feedback ([#1040](https://github.com/nanobpm/nano-workforce/issues/1040)) ([60c40a7](https://github.com/nanobpm/nano-workforce/commit/60c40a7449a59ead3b0bd56483e063e0c6af185e)), closes [#1039](https://github.com/nanobpm/nano-workforce/issues/1039)

## [0.222.6](https://github.com/nanobpm/nano-workforce/compare/v0.222.5...v0.222.6) (2026-11-23)

### Bug Fixes

* **convergence:** reset per-round routing vars at round entry and gate on Copilot's overall verdict ([#1036](https://github.com/nanobpm/nano-workforce/issues/1036)) ([45b154e](https://github.com/nanobpm/nano-workforce/commit/45b154e3a7a5758e447cd60fd0fce0daac24f568)), closes [#1032](https://github.com/nanobpm/nano-workforce/issues/1032) [#1032](https://github.com/nanobpm/nano-workforce/issues/1032) [#1032](https://github.com/nanobpm/nano-workforce/issues/1032)

## [0.222.5](https://github.com/nanobpm/nano-workforce/compare/v0.222.4...v0.222.5) (2026-11-23)

### Bug Fixes

* **merge:** always request the head-current review; name the unreviewed head in escalation and /status ([#1035](https://github.com/nanobpm/nano-workforce/issues/1035)) ([a76f72e](https://github.com/nanobpm/nano-workforce/commit/a76f72e4cb343978cecbbfffa7b35f038bd2ba61)), closes [#1034](https://github.com/nanobpm/nano-workforce/issues/1034)

## [0.222.4](https://github.com/nanobpm/nano-workforce/compare/v0.222.3...v0.222.4) (2026-11-23)

### Bug Fixes

* **delivery-graph:** require a merged-PR gate on edges out of a merge:true agent ([#1033](https://github.com/nanobpm/nano-workforce/issues/1033)) ([fb99617](https://github.com/nanobpm/nano-workforce/commit/fb996171dfa63a6c20e0d25a469ad51558f6feab)), closes [#1031](https://github.com/nanobpm/nano-workforce/issues/1031) [#962](https://github.com/nanobpm/nano-workforce/issues/962) [#962](https://github.com/nanobpm/nano-workforce/issues/962) [#1031](https://github.com/nanobpm/nano-workforce/issues/1031) [#88](https://github.com/nanobpm/nano-workforce/issues/88) [#92](https://github.com/nanobpm/nano-workforce/issues/92)

## [0.222.3](https://github.com/nanobpm/nano-workforce/compare/v0.222.2...v0.222.3) (2026-11-23)

### Bug Fixes

* **delivery-graph:** propagate agent job result (pr) to the node scope for enrollment ([#1030](https://github.com/nanobpm/nano-workforce/issues/1030)) ([80433d2](https://github.com/nanobpm/nano-workforce/commit/80433d22186eb7479f709f92e9b6700f15765099)), closes [#1029](https://github.com/nanobpm/nano-workforce/issues/1029)

## [0.222.2](https://github.com/nanobpm/nano-workforce/compare/v0.222.1...v0.222.2) (2026-11-22)

### Bug Fixes

* **delivery:** start agent-node work SLA on job activation, not node entry ([#1021](https://github.com/nanobpm/nano-workforce/issues/1021)) ([aee0c2e](https://github.com/nanobpm/nano-workforce/commit/aee0c2e9c0afaac5a293e7d4a125356b74acafb1)), closes [#1016](https://github.com/nanobpm/nano-workforce/issues/1016) [#1020](https://github.com/nanobpm/nano-workforce/issues/1020) [#1016](https://github.com/nanobpm/nano-workforce/issues/1016)

## [0.222.1](https://github.com/nanobpm/nano-workforce/compare/v0.222.0...v0.222.1) (2026-11-22)

### Bug Fixes

* **converge:** stop dispatching agent jobs once the PR is merged or closed ([#1027](https://github.com/nanobpm/nano-workforce/issues/1027)) ([df57889](https://github.com/nanobpm/nano-workforce/commit/df57889a62581d0157898d6a63c4c35e93fbba84)), closes [#1023](https://github.com/nanobpm/nano-workforce/issues/1023)

## [0.222.0](https://github.com/nanobpm/nano-workforce/compare/v0.221.1...v0.222.0) (2026-11-22)

### Features

* **cancel:** distinct neutral cancelled terminal status + one canonical terminal mapping across run kinds ([#996](https://github.com/nanobpm/nano-workforce/issues/996)) ([28df9c4](https://github.com/nanobpm/nano-workforce/commit/28df9c4de9e5a308194888d968dcdd23b9315b85)), closes [#994](https://github.com/nanobpm/nano-workforce/issues/994) [#995](https://github.com/nanobpm/nano-workforce/issues/995)
* **delivery-graph:** degrade gracefully when layout fails or times out ([#1006](https://github.com/nanobpm/nano-workforce/issues/1006)) ([af73fc1](https://github.com/nanobpm/nano-workforce/commit/af73fc106e1e2e4d80a245d6622d63f38577b513)), closes [#1005](https://github.com/nanobpm/nano-workforce/issues/1005)

## [0.221.1](https://github.com/nanobpm/nano-workforce/compare/v0.221.0...v0.221.1) (2026-11-22)

### Bug Fixes

* **implement-cell:** reconcile 'opened' results with no pr key ([#1013](https://github.com/nanobpm/nano-workforce/issues/1013)) ([338d7a2](https://github.com/nanobpm/nano-workforce/commit/338d7a2bba5ca2cc0bc286b615f0def6e745bb02)), closes [#1011](https://github.com/nanobpm/nano-workforce/issues/1011)

## [0.221.0](https://github.com/nanobpm/nano-workforce/compare/v0.220.0...v0.221.0) (2026-11-22)

### Features

* **feature:** implement agents re-read operator feedback at checkpoints before the PR exists ([#1002](https://github.com/nanobpm/nano-workforce/issues/1002)) ([3082796](https://github.com/nanobpm/nano-workforce/commit/3082796f8c125007225c4b45d497de9502de4557)), closes [#986](https://github.com/nanobpm/nano-workforce/issues/986) [#986](https://github.com/nanobpm/nano-workforce/issues/986)

## [0.220.0](https://github.com/nanobpm/nano-workforce/compare/v0.219.2...v0.220.0) (2026-11-22)

### Features

* **readiness:** first-class `issue` wait-probe kind for delivery graphs ([#1000](https://github.com/nanobpm/nano-workforce/issues/1000)) ([98465d4](https://github.com/nanobpm/nano-workforce/commit/98465d45fd6414c61615112515861b6a6fd41acf)), closes [#548](https://github.com/nanobpm/nano-workforce/issues/548) [#992](https://github.com/nanobpm/nano-workforce/issues/992) [#997](https://github.com/nanobpm/nano-workforce/issues/997)

### Bug Fixes

* **upgrade:** reinstall dependencies after overlaying a release ([#1009](https://github.com/nanobpm/nano-workforce/issues/1009)) ([64ebba9](https://github.com/nanobpm/nano-workforce/commit/64ebba9fd23ddcd2a740bde486965799df671d7e)), closes [#1008](https://github.com/nanobpm/nano-workforce/issues/1008)

## [0.219.2](https://github.com/nanobpm/nano-workforce/compare/v0.219.1...v0.219.2) (2026-11-22)

### Bug Fixes

* **delivery-graph:** stale adopted PR no longer completes an agent node ([#1015](https://github.com/nanobpm/nano-workforce/issues/1015)) ([7ebbf1a](https://github.com/nanobpm/nano-workforce/commit/7ebbf1afeb9f7d90f6d46d957fbf707ad938cea8)), closes [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014) [#1014](https://github.com/nanobpm/nano-workforce/issues/1014)

## [0.219.1](https://github.com/nanobpm/nano-workforce/compare/v0.219.0...v0.219.1) (2026-11-22)

### Bug Fixes

* **convergence:** merge converged PRs instead of escalating 'head did not advance' ([#1019](https://github.com/nanobpm/nano-workforce/issues/1019)) ([c8d18a0](https://github.com/nanobpm/nano-workforce/commit/c8d18a0e0b201f768ba4dfffc9d93de28a71edd7)), closes [#1018](https://github.com/nanobpm/nano-workforce/issues/1018)

## [0.219.0](https://github.com/nanobpm/nano-workforce/compare/v0.218.3...v0.219.0) (2026-11-22)

### Features

* **plan-fanout:** converge each slice PR inside the epic via converge-cell ([#1010](https://github.com/nanobpm/nano-workforce/issues/1010)) ([422bb4b](https://github.com/nanobpm/nano-workforce/commit/422bb4b08c030bdae6fad8e97aef74664f3ed53b)), closes [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#916](https://github.com/nanobpm/nano-workforce/issues/916) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#889](https://github.com/nanobpm/nano-workforce/issues/889) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#test-open-tx](https://github.com/nanobpm/nano-workforce/issues/test-open-tx) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007) [#1007](https://github.com/nanobpm/nano-workforce/issues/1007)

## [0.218.3](https://github.com/nanobpm/nano-workforce/compare/v0.218.2...v0.218.3) (2026-11-22)

### Bug Fixes

* **deps:** adopt @nanobpm/urban ^0.99.1, urban-testkit ^1.7.1, workflow ^0.20.0 ([#1017](https://github.com/nanobpm/nano-workforce/issues/1017)) ([916ad83](https://github.com/nanobpm/nano-workforce/commit/916ad830de727b6b561b417ccbcabb1731ecaaa9))

## [0.218.2](https://github.com/nanobpm/nano-workforce/compare/v0.218.1...v0.218.2) (2026-11-21)

### Bug Fixes

* **layout:** pin bpmn-auto-layout to the uncapped [#162](https://github.com/nanobpm/nano-workforce/issues/162) fork build ([#1004](https://github.com/nanobpm/nano-workforce/issues/1004)) ([09e58c7](https://github.com/nanobpm/nano-workforce/commit/09e58c7bd610bcd6f56ee766922ebc1a7f751f73)), closes [#1003](https://github.com/nanobpm/nano-workforce/issues/1003)

## [0.218.1](https://github.com/nanobpm/nano-workforce/compare/v0.218.0...v0.218.1) (2026-11-21)

### Bug Fixes

* **processes:** unassigned escalations create the task instead of an incident ([#999](https://github.com/nanobpm/nano-workforce/issues/999)) ([ea918f2](https://github.com/nanobpm/nano-workforce/commit/ea918f287155e4f9f1cd7b9819bd4d2f5e3c766f)), closes [#1421](https://github.com/nanobpm/nano-workforce/issues/1421) [#998](https://github.com/nanobpm/nano-workforce/issues/998)

## [0.218.0](https://github.com/nanobpm/nano-workforce/compare/v0.217.0...v0.218.0) (2026-11-21)

### Features

* **api:** cli ergonomics — start pr, workers list, graph show, typed escalation answers, default base ([#991](https://github.com/nanobpm/nano-workforce/issues/991)) ([b9cb2b9](https://github.com/nanobpm/nano-workforce/commit/b9cb2b9e869c0c4308b3f8d3475167f401acff58)), closes [#989](https://github.com/nanobpm/nano-workforce/issues/989) [#989](https://github.com/nanobpm/nano-workforce/issues/989) [#715](https://github.com/nanobpm/nano-workforce/issues/715)

## [0.217.0](https://github.com/nanobpm/nano-workforce/compare/v0.216.1...v0.217.0) (2026-11-21)

### Features

* **feature:** agents see post-start operator feedback; gate convergence until acknowledged ([#987](https://github.com/nanobpm/nano-workforce/issues/987)) ([ec56fb5](https://github.com/nanobpm/nano-workforce/commit/ec56fb534dd19fe9b98cb87ff8c89c83eba0cec5)), closes [#985](https://github.com/nanobpm/nano-workforce/issues/985)

### Bug Fixes

* **readiness:** open epic/--behind gates on GitHub issue closure, not only nwf lineage ([#993](https://github.com/nanobpm/nano-workforce/issues/993)) ([0d01035](https://github.com/nanobpm/nano-workforce/commit/0d01035500d9a787b2108222cd6bd22bfc7c2c84)), closes [#992](https://github.com/nanobpm/nano-workforce/issues/992) [#992](https://github.com/nanobpm/nano-workforce/issues/992) [#992](https://github.com/nanobpm/nano-workforce/issues/992) [#992](https://github.com/nanobpm/nano-workforce/issues/992) [#992](https://github.com/nanobpm/nano-workforce/issues/992)

## [0.216.1](https://github.com/nanobpm/nano-workforce/compare/v0.216.0...v0.216.1) (2026-11-21)

### Bug Fixes

* **converge:** stop false husk escalations (IDLE agents, mid-round merges, red CI, cancel) ([#990](https://github.com/nanobpm/nano-workforce/issues/990)) ([0f78a8d](https://github.com/nanobpm/nano-workforce/commit/0f78a8d87a21bde4c1d41396ac478cdcdbcc8135)), closes [c8ctl-plugin-nano#318](https://github.com/nanobpm/c8ctl-plugin-nano/issues/318) [#988](https://github.com/nanobpm/nano-workforce/issues/988)

## [0.216.0](https://github.com/nanobpm/nano-workforce/compare/v0.215.0...v0.216.0) (2026-11-21)

### Features

* **abandon:** make the worker lease fence the primary cancel check; app URLs advisory ([#984](https://github.com/nanobpm/nano-workforce/issues/984)) ([b5358ea](https://github.com/nanobpm/nano-workforce/commit/b5358ea5ad7b7c610c30a5689875cb1f23b299d1)), closes [c8ctl-plugin-nano#320](https://github.com/nanobpm/c8ctl-plugin-nano/issues/320) [#981](https://github.com/nanobpm/nano-workforce/issues/981)

## [0.215.0](https://github.com/nanobpm/nano-workforce/compare/v0.214.0...v0.215.0) (2026-11-20)

### Features

* **processes:** message start events so entry processes are MCP process tools ([#983](https://github.com/nanobpm/nano-workforce/issues/983)) ([e10dcce](https://github.com/nanobpm/nano-workforce/commit/e10dcce518687b792d8c3c0670c42e6501c2036e)), closes [nano-bpm#1499](https://github.com/nanobpm/nano-bpm/issues/1499) [nano-bpm#1738](https://github.com/nanobpm/nano-bpm/issues/1738) [#975](https://github.com/nanobpm/nano-workforce/issues/975) [#976](https://github.com/nanobpm/nano-workforce/issues/976)

## [0.214.0](https://github.com/nanobpm/nano-workforce/compare/v0.213.0...v0.214.0) (2026-11-20)

### Features

* **processes:** declare data envelopes on process start events ([#979](https://github.com/nanobpm/nano-workforce/issues/979)) ([bd64fc2](https://github.com/nanobpm/nano-workforce/commit/bd64fc29b7040a62cd5cdd64ccebdf9d94cb689e)), closes [#975](https://github.com/nanobpm/nano-workforce/issues/975)

## [0.213.0](https://github.com/nanobpm/nano-workforce/compare/v0.212.0...v0.213.0) (2026-11-20)

### ⚠ BREAKING CHANGES

* **api:** v0.212.0 is the release that carried both shapes; this
release removes the legacy names. API clients must switch to the
canonical names (or stay pinned to v0.212.0):
- `processKey` / `process_key` on responses → `processInstanceKey`;
  `getPrHistory?processKey=` → `?processInstanceKey=`.
- Transcript/supply `bpmnProcessId` → `processDefinitionId`.
- `acknowledge*` bodies: `pr_key`/`feature_key`/`plan_key`/`run_key` →
  `prKey`/`featureKey`/`planKey`/`runKey`.
- List responses: the per-list arrays (`prs`/`deliveries`, `escalations`,
  `incidents`, `records`, `threads`, `instances`, `proposals`, `entries`,
  `transcripts`) and `count` → `items` + `page.totalItems`. `/status`
  returns a single `items` list where each row has `kind: "pr"|"delivery"`.
  The blackboard keeps its top-level `cursor`.

Signed-off-by: Josh Wulf <josh.wulf@camunda.com>

### Features

* **api:** remove deprecated processKey and legacy list fields ([#982](https://github.com/nanobpm/nano-workforce/issues/982)) ([93cdafb](https://github.com/nanobpm/nano-workforce/commit/93cdafb1c8a896339173e724aa264cf7bf838846)), closes [#972](https://github.com/nanobpm/nano-workforce/issues/972) [#972](https://github.com/nanobpm/nano-workforce/issues/972) [#972](https://github.com/nanobpm/nano-workforce/issues/972)

## [0.212.0](https://github.com/nanobpm/nano-workforce/compare/v0.211.4...v0.212.0) (2026-11-20)

### Features

* **api:** add Camunda key names and items/page lists alongside deprecated fields ([#980](https://github.com/nanobpm/nano-workforce/issues/980)) ([ff4c971](https://github.com/nanobpm/nano-workforce/commit/ff4c9714b2af8c4379891028f97253222df94a7a)), closes [#972](https://github.com/nanobpm/nano-workforce/issues/972) [#715](https://github.com/nanobpm/nano-workforce/issues/715)

## [0.211.4](https://github.com/nanobpm/nano-workforce/compare/v0.211.3...v0.211.4) (2026-11-20)

### Bug Fixes

* **openapi:** quote summaries/descriptions containing ' #' so they are not truncated ([#973](https://github.com/nanobpm/nano-workforce/issues/973)) ([3bfc56a](https://github.com/nanobpm/nano-workforce/commit/3bfc56a9ca01c1a89819af5031298b9cafdccb26)), closes [#970](https://github.com/nanobpm/nano-workforce/issues/970) [#970](https://github.com/nanobpm/nano-workforce/issues/970)

## [0.211.3](https://github.com/nanobpm/nano-workforce/compare/v0.211.2...v0.211.3) (2026-11-20)

### Bug Fixes

* **status:** surface merge-stage agent (fix-ci, rebase) as activeWorker ([#974](https://github.com/nanobpm/nano-workforce/issues/974)) ([c297160](https://github.com/nanobpm/nano-workforce/commit/c29716012301406a8bdd2bd702b6ef165c122013)), closes [#971](https://github.com/nanobpm/nano-workforce/issues/971)

## [0.211.2](https://github.com/nanobpm/nano-workforce/compare/v0.211.1...v0.211.2) (2026-11-17)

### Bug Fixes

* **feature:** reconcile a self-reported blocked run with the remote before parking it for a human ([#968](https://github.com/nanobpm/nano-workforce/issues/968)) ([e813785](https://github.com/nanobpm/nano-workforce/commit/e81378571d4e07990fea6bcc2431bc56499e4d7a)), closes [#967](https://github.com/nanobpm/nano-workforce/issues/967) [#967](https://github.com/nanobpm/nano-workforce/issues/967) [#967](https://github.com/nanobpm/nano-workforce/issues/967) [#951](https://github.com/nanobpm/nano-workforce/issues/951)

## [0.211.1](https://github.com/nanobpm/nano-workforce/compare/v0.211.0...v0.211.1) (2026-11-14)

### Bug Fixes

* **delivery-graph:** lower agent.converge/agent.merge flags into a real convergence enrollment ([#964](https://github.com/nanobpm/nano-workforce/issues/964)) ([deb5e33](https://github.com/nanobpm/nano-workforce/commit/deb5e33400a0e259b92660c50cbb527343660754)), closes [#962](https://github.com/nanobpm/nano-workforce/issues/962)

## [0.211.0](https://github.com/nanobpm/nano-workforce/compare/v0.210.2...v0.211.0) (2026-11-14)

### Features

* **openapi:** add x-cli command projection to every operation ([#963](https://github.com/nanobpm/nano-workforce/issues/963)) ([4ba5c8c](https://github.com/nanobpm/nano-workforce/commit/4ba5c8c61e6d5bfceaff3883c1719795797eb9a4)), closes [#961](https://github.com/nanobpm/nano-workforce/issues/961) [#961](https://github.com/nanobpm/nano-workforce/issues/961)

## [0.210.2](https://github.com/nanobpm/nano-workforce/compare/v0.210.1...v0.210.2) (2026-11-14)

### Bug Fixes

* **tracking:** merged PRs no longer derive 'abandoned' when their run was terminated ([#960](https://github.com/nanobpm/nano-workforce/issues/960)) ([56f0ff4](https://github.com/nanobpm/nano-workforce/commit/56f0ff4c4a3a0d8a3cf68745b1f7b9bf539987da)), closes [nano-bpm#1579](https://github.com/nanobpm/nano-bpm/issues/1579) [#959](https://github.com/nanobpm/nano-workforce/issues/959)

## [0.210.1](https://github.com/nanobpm/nano-workforce/compare/v0.210.0...v0.210.1) (2026-11-12)

### Bug Fixes

* **merge:** same-named check-runs from different events are different gates ([#957](https://github.com/nanobpm/nano-workforce/issues/957)) ([e2c4e96](https://github.com/nanobpm/nano-workforce/commit/e2c4e966b566ce8b4bdc19e84bceb130909a981c)), closes [#348](https://github.com/nanobpm/nano-workforce/issues/348) [camunda/console-api-js#17](https://github.com/camunda/console-api-js/issues/17) [#348](https://github.com/nanobpm/nano-workforce/issues/348) [#955](https://github.com/nanobpm/nano-workforce/issues/955) [#955](https://github.com/nanobpm/nano-workforce/issues/955) [#951](https://github.com/nanobpm/nano-workforce/issues/951) [#955](https://github.com/nanobpm/nano-workforce/issues/955)

## [0.210.0](https://github.com/nanobpm/nano-workforce/compare/v0.209.1...v0.210.0) (2026-11-12)

### Features

* accept custom instructions on convergence-loop start ([#958](https://github.com/nanobpm/nano-workforce/issues/958)) ([c1a72ce](https://github.com/nanobpm/nano-workforce/commit/c1a72ce90744ccd23aa8160d20f0add2779db837)), closes [#956](https://github.com/nanobpm/nano-workforce/issues/956) [#916](https://github.com/nanobpm/nano-workforce/issues/916) [#956](https://github.com/nanobpm/nano-workforce/issues/956) [#956](https://github.com/nanobpm/nano-workforce/issues/956) [#956](https://github.com/nanobpm/nano-workforce/issues/956) [#887](https://github.com/nanobpm/nano-workforce/issues/887)

## [0.209.1](https://github.com/nanobpm/nano-workforce/compare/v0.209.0...v0.209.1) (2026-11-12)

### Bug Fixes

* **merge-loop:** land CLEAN mergify-queue PRs instead of escalating; never escalate merged PRs ([#953](https://github.com/nanobpm/nano-workforce/issues/953)) ([5b70c17](https://github.com/nanobpm/nano-workforce/commit/5b70c1733cd919fcc8f43ca118a863d3714030ea)), closes [#951](https://github.com/nanobpm/nano-workforce/issues/951) [#951](https://github.com/nanobpm/nano-workforce/issues/951)

## [0.209.0](https://github.com/nanobpm/nano-workforce/compare/v0.208.5...v0.209.0) (2026-11-12)

### Features

* **nav:** green Delivery Graphs badge counting staged proposals awaiting approval ([#954](https://github.com/nanobpm/nano-workforce/issues/954)) ([21622b4](https://github.com/nanobpm/nano-workforce/commit/21622b4529383c575de7ffcf77548a704353c4d4))

## [0.208.5](https://github.com/nanobpm/nano-workforce/compare/v0.208.4...v0.208.5) (2026-11-11)

### Bug Fixes

* **status:** serve the /status merge policy from a durable pull_requests projection ([#950](https://github.com/nanobpm/nano-workforce/issues/950)) ([c3f19d5](https://github.com/nanobpm/nano-workforce/commit/c3f19d50ef6cf4f731f50ab778b5cd7ebdb3454e)), closes [#937](https://github.com/nanobpm/nano-workforce/issues/937) [#937](https://github.com/nanobpm/nano-workforce/issues/937) [#947](https://github.com/nanobpm/nano-workforce/issues/947)

## [0.208.4](https://github.com/nanobpm/nano-workforce/compare/v0.208.3...v0.208.4) (2026-11-11)

### Bug Fixes

* **plan-fanout:** emit deterministic branch.create on the implement-cell envelope ([#945](https://github.com/nanobpm/nano-workforce/issues/945)) ([#946](https://github.com/nanobpm/nano-workforce/issues/946)) ([0977243](https://github.com/nanobpm/nano-workforce/commit/097724344a2f3942af5b1796e2e0a7e8363b44f9))

## [0.208.3](https://github.com/nanobpm/nano-workforce/compare/v0.208.2...v0.208.3) (2026-11-11)

### Bug Fixes

* **merge:** never retire a merge loop into nothing on the convergence hand-off ([#944](https://github.com/nanobpm/nano-workforce/issues/944)) ([ff42e2a](https://github.com/nanobpm/nano-workforce/commit/ff42e2a6fa77fd780949822adf3d4f2b9caefc38)), closes [nanobpm/nano-bpm#1452](https://github.com/nanobpm/nano-bpm/issues/1452) [#939](https://github.com/nanobpm/nano-workforce/issues/939) [#943](https://github.com/nanobpm/nano-workforce/issues/943)

## [0.208.2](https://github.com/nanobpm/nano-workforce/compare/v0.208.1...v0.208.2) (2026-11-10)

### Bug Fixes

* **status:** batch the /status merge-policy engine read into one call ([#937](https://github.com/nanobpm/nano-workforce/issues/937)) ([a9778e1](https://github.com/nanobpm/nano-workforce/commit/a9778e1c7db7205fe0b3b5dfebc597468c4e66f4)), closes [issue-#916](https://github.com/nanobpm/issue-/issues/916) [#916](https://github.com/nanobpm/nano-workforce/issues/916) [#936](https://github.com/nanobpm/nano-workforce/issues/936)

## [0.208.1](https://github.com/nanobpm/nano-workforce/compare/v0.208.0...v0.208.1) (2026-11-10)

### Bug Fixes

* **deps:** update dependency @nanobpm/agentic to ^0.16.0 ([#942](https://github.com/nanobpm/nano-workforce/issues/942)) ([9080010](https://github.com/nanobpm/nano-workforce/commit/9080010a73e54c922991be86b54d3f76a1b264e8))

## [0.208.0](https://github.com/nanobpm/nano-workforce/compare/v0.207.0...v0.208.0) (2026-11-10)

### Features

* **merge:** request the head-current Copilot review after a loop-authored head move ([#941](https://github.com/nanobpm/nano-workforce/issues/941)) ([0e2d50e](https://github.com/nanobpm/nano-workforce/commit/0e2d50e8610beb5e939cd3a143d28e62d690f272)), closes [#939](https://github.com/nanobpm/nano-workforce/issues/939)

## [0.207.0](https://github.com/nanobpm/nano-workforce/compare/v0.206.4...v0.207.0) (2026-11-09)

### Features

* **status:** surface engine incidents on loop and delivery rows with a retry action ([#938](https://github.com/nanobpm/nano-workforce/issues/938)) ([e3955c8](https://github.com/nanobpm/nano-workforce/commit/e3955c8145a966a29806400872b7a9c362d1d992)), closes [#931](https://github.com/nanobpm/nano-workforce/issues/931) [#931](https://github.com/nanobpm/nano-workforce/issues/931)

## [0.206.4](https://github.com/nanobpm/nano-workforce/compare/v0.206.3...v0.206.4) (2026-11-09)

### Bug Fixes

* **delivery:** accept affirmative-completion aliases as producer terminal-success statuses ([#934](https://github.com/nanobpm/nano-workforce/issues/934)) ([b8c5e4e](https://github.com/nanobpm/nano-workforce/commit/b8c5e4e5cb59ce42bb2d6573e107d1865393fa27)), closes [731/#760](https://github.com/731/nano-workforce/issues/760) [nano-bpm#1337](https://github.com/nanobpm/nano-bpm/issues/1337) [#1464](https://github.com/nanobpm/nano-workforce/issues/1464) [nano-bpm#1463](https://github.com/nanobpm/nano-bpm/issues/1463) [#1476](https://github.com/nanobpm/nano-workforce/issues/1476) [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#760](https://github.com/nanobpm/nano-workforce/issues/760) [#761](https://github.com/nanobpm/nano-workforce/issues/761)

## [0.206.3](https://github.com/nanobpm/nano-workforce/compare/v0.206.2...v0.206.3) (2026-11-09)

### Bug Fixes

* **merge:** never escalate a PR that already landed when the queue landing timeout fires ([#935](https://github.com/nanobpm/nano-workforce/issues/935)) ([f731dc6](https://github.com/nanobpm/nano-workforce/commit/f731dc60dc0cb7480b425e88d1d216b95d63a5c1)), closes [#933](https://github.com/nanobpm/nano-workforce/issues/933)

## [0.206.2](https://github.com/nanobpm/nano-workforce/compare/v0.206.1...v0.206.2) (2026-11-09)

### Bug Fixes

* **merge:** let a DIRTY state outrank absent required checks so a conflicting PR reaches the rebase arm ([#930](https://github.com/nanobpm/nano-workforce/issues/930)) ([71984d5](https://github.com/nanobpm/nano-workforce/commit/71984d5d607151b2c3690a12d6b05537b24c3ece)), closes [#392](https://github.com/nanobpm/nano-workforce/issues/392) [nanobpm/nano-bpm#1444](https://github.com/nanobpm/nano-bpm/issues/1444) [#929](https://github.com/nanobpm/nano-workforce/issues/929)

## [0.206.1](https://github.com/nanobpm/nano-workforce/compare/v0.206.0...v0.206.1) (2026-11-08)

### Bug Fixes

* **merge:** fail the review backstop closed and retire review waits on merged PRs ([#928](https://github.com/nanobpm/nano-workforce/issues/928)) ([973c161](https://github.com/nanobpm/nano-workforce/commit/973c161d8b279db21915601647c5e8c43f3cac2f)), closes [nano-bpm#1467](https://github.com/nanobpm/nano-bpm/issues/1467) [#927](https://github.com/nanobpm/nano-workforce/issues/927)

## [0.206.0](https://github.com/nanobpm/nano-workforce/compare/v0.205.2...v0.206.0) (2026-11-08)

### Features

* **version:** bake the git SHA into release packages and report identity on /status ([#926](https://github.com/nanobpm/nano-workforce/issues/926)) ([e5eedca](https://github.com/nanobpm/nano-workforce/commit/e5eedca0ee28db1f54167b4bb962ce4c06776e9f)), closes [#925](https://github.com/nanobpm/nano-workforce/issues/925) [#925](https://github.com/nanobpm/nano-workforce/issues/925) [#925](https://github.com/nanobpm/nano-workforce/issues/925) [#925](https://github.com/nanobpm/nano-workforce/issues/925)

## [0.205.2](https://github.com/nanobpm/nano-workforce/compare/v0.205.1...v0.205.2) (2026-11-08)

### Bug Fixes

* **convergence:** fail closed when no head-current Copilot review exists ([#924](https://github.com/nanobpm/nano-workforce/issues/924)) ([e0ded57](https://github.com/nanobpm/nano-workforce/commit/e0ded57e0888755fa6fd77495f3361e8dafc0980)), closes [#923](https://github.com/nanobpm/nano-workforce/issues/923) [nano-bpm#1443](https://github.com/nanobpm/nano-bpm/issues/1443) [#923](https://github.com/nanobpm/nano-workforce/issues/923) [#923](https://github.com/nanobpm/nano-workforce/issues/923) [#923](https://github.com/nanobpm/nano-workforce/issues/923) [#923](https://github.com/nanobpm/nano-workforce/issues/923)

## [0.205.1](https://github.com/nanobpm/nano-workforce/compare/v0.205.0...v0.205.1) (2026-11-06)

### Bug Fixes

* **merge:** classify BLOCKED merge state and route unresolved review threads back into convergence ([#922](https://github.com/nanobpm/nano-workforce/issues/922)) ([5265f66](https://github.com/nanobpm/nano-workforce/commit/5265f66f7a0aca05fbb205c15b2ee0ef45c2aead)), closes [nano-bpm#1427](https://github.com/nanobpm/nano-bpm/issues/1427) [#921](https://github.com/nanobpm/nano-workforce/issues/921) [#921](https://github.com/nanobpm/nano-workforce/issues/921) [pre-#921](https://github.com/nanobpm/pre-/issues/921) [#921](https://github.com/nanobpm/nano-workforce/issues/921) [pre-#921](https://github.com/nanobpm/pre-/issues/921) [#921](https://github.com/nanobpm/nano-workforce/issues/921)

## [0.205.0](https://github.com/nanobpm/nano-workforce/compare/v0.204.1...v0.205.0) (2026-11-04)

### Features

* **convergence:** make PR merge intent explicit — carry autoMerge end to end and show the effective merge policy in /status ([#917](https://github.com/nanobpm/nano-workforce/issues/917)) ([31e5b26](https://github.com/nanobpm/nano-workforce/commit/31e5b26f745f58920a9528bb448fe650af9631e3)), closes [#916](https://github.com/nanobpm/nano-workforce/issues/916) [#916](https://github.com/nanobpm/nano-workforce/issues/916)

## [0.204.1](https://github.com/nanobpm/nano-workforce/compare/v0.204.0...v0.204.1) (2026-11-04)

### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.98.0 ([#918](https://github.com/nanobpm/nano-workforce/issues/918)) ([f6c403f](https://github.com/nanobpm/nano-workforce/commit/f6c403f63576bf38daa44084c0d16efa7ad40d35))

## [0.204.0](https://github.com/nanobpm/nano-workforce/compare/v0.203.1...v0.204.0) (2026-11-04)

### Features

* **feature-run:** post one idempotent "PR opened" comment on the claimed issue ([#912](https://github.com/nanobpm/nano-workforce/issues/912)) ([6c9219a](https://github.com/nanobpm/nano-workforce/commit/6c9219a8e2ca8ba3c495e07c20ee4ae9c3bf60be)), closes [camunda/camunda#19090](https://github.com/camunda/camunda/issues/19090) [#n](https://github.com/nanobpm/nano-workforce/issues/n) [#907](https://github.com/nanobpm/nano-workforce/issues/907) [#907](https://github.com/nanobpm/nano-workforce/issues/907)

## [0.203.1](https://github.com/nanobpm/nano-workforce/compare/v0.203.0...v0.203.1) (2026-11-03)

### Documentation

* shorten the operator guide and skill (64 KB → 26 KB) ([#909](https://github.com/nanobpm/nano-workforce/issues/909)) ([3a0be17](https://github.com/nanobpm/nano-workforce/commit/3a0be17b9f061c006e718f38773ebfffdc690cb4)), closes [sibling/#NNN](https://github.com/sibling/nano-workforce/issues/NNN) [#908](https://github.com/nanobpm/nano-workforce/issues/908) [#666](https://github.com/nanobpm/nano-workforce/issues/666)

## [0.203.0](https://github.com/nanobpm/nano-workforce/compare/v0.202.0...v0.203.0) (2026-10-13)

### Features

* **escalation-steward:** opt-in auto-resolution of escalations with a reviewable record (Closes [#889](https://github.com/nanobpm/nano-workforce/issues/889)) ([#892](https://github.com/nanobpm/nano-workforce/issues/892)) ([cd1c9eb](https://github.com/nanobpm/nano-workforce/commit/cd1c9eb58bc44b7af0c66d4c1a7bc615920a46d2)), closes [887/#888](https://github.com/887/nano-workforce/issues/888) [#833](https://github.com/nanobpm/nano-workforce/issues/833) [o/r#1](https://github.com/o/r/issues/1) [o/r#1](https://github.com/o/r/issues/1)

## [0.202.0](https://github.com/nanobpm/nano-workforce/compare/v0.201.5...v0.202.0) (2026-10-12)

### Features

* **agentic:** authoritative claim resync on supervisor reconnect (Closes [#893](https://github.com/nanobpm/nano-workforce/issues/893)) ([#894](https://github.com/nanobpm/nano-workforce/issues/894)) ([2f39fcb](https://github.com/nanobpm/nano-workforce/commit/2f39fcb680ccafa22f633b409e2f66674ae85a7c))

## [0.201.5](https://github.com/nanobpm/nano-workforce/compare/v0.201.4...v0.201.5) (2026-10-11)

### Bug Fixes

* protect engine-owned process vars from agent-completion clobber (Closes [#887](https://github.com/nanobpm/nano-workforce/issues/887)) ([#888](https://github.com/nanobpm/nano-workforce/issues/888)) ([4245287](https://github.com/nanobpm/nano-workforce/commit/4245287e3d7553881f29bdda50cbd6d2b60b6268))

## [0.201.4](https://github.com/nanobpm/nano-workforce/compare/v0.201.3...v0.201.4) (2026-10-11)

### Bug Fixes

* **delivery-graph:** emit zeebe:agentDefinition marker on every compiled agent cell (prompt-less, Option (a)) ([#886](https://github.com/nanobpm/nano-workforce/issues/886)) ([1e4fa4f](https://github.com/nanobpm/nano-workforce/commit/1e4fa4f46aad542b2e6fc175a3af0b46d0980f50)), closes [#464](https://github.com/nanobpm/nano-workforce/issues/464) [#745](https://github.com/nanobpm/nano-workforce/issues/745) [#884](https://github.com/nanobpm/nano-workforce/issues/884) [#884](https://github.com/nanobpm/nano-workforce/issues/884) [#776](https://github.com/nanobpm/nano-workforce/issues/776) [#884](https://github.com/nanobpm/nano-workforce/issues/884) [#884](https://github.com/nanobpm/nano-workforce/issues/884) [#884](https://github.com/nanobpm/nano-workforce/issues/884)

## [0.201.3](https://github.com/nanobpm/nano-workforce/compare/v0.201.2...v0.201.3) (2026-10-10)

### Bug Fixes

* **repo-envelope:** emit branch.create as a top-level sibling of repository ([#885](https://github.com/nanobpm/nano-workforce/issues/885)) ([abb7b1c](https://github.com/nanobpm/nano-workforce/commit/abb7b1cc8439229724668fa85ffac22afd95c470)), closes [nanobpm/nano-bpm#1344](https://github.com/nanobpm/nano-bpm/issues/1344) [#227](https://github.com/nanobpm/nano-workforce/issues/227) [#882](https://github.com/nanobpm/nano-workforce/issues/882)

## [0.201.2](https://github.com/nanobpm/nano-workforce/compare/v0.201.1...v0.201.2) (2026-10-08)

### Bug Fixes

* distinguish never-started agent jobs from hung ones in SLA escalations ([#881](https://github.com/nanobpm/nano-workforce/issues/881)) ([da2bc79](https://github.com/nanobpm/nano-workforce/commit/da2bc7915c6cd8ef72bae7bdec2069d09ba091eb)), closes [#879](https://github.com/nanobpm/nano-workforce/issues/879) [#879](https://github.com/nanobpm/nano-workforce/issues/879) [#879](https://github.com/nanobpm/nano-workforce/issues/879)

## [0.201.1](https://github.com/nanobpm/nano-workforce/compare/v0.201.0...v0.201.1) (2026-10-07)

### Bug Fixes

* **delivery-graph:** actionable node escalations — node-local agent results, retry-node, inputs preflight ([#863](https://github.com/nanobpm/nano-workforce/issues/863)) ([50f7595](https://github.com/nanobpm/nano-workforce/commit/50f7595f3156b2e1e9d52e30e87d3e1c22951dc8)), closes [nano-bpm#1335](https://github.com/nanobpm/nano-bpm/issues/1335) [nano-bpm#1334](https://github.com/nanobpm/nano-bpm/issues/1334) [nano-bpm#1336](https://github.com/nanobpm/nano-bpm/issues/1336) [nanobpm/nano-workforce#866](https://github.com/nanobpm/nano-workforce/issues/866) [nano-bpm#1336](https://github.com/nanobpm/nano-bpm/issues/1336) [nano-bpm#1334](https://github.com/nanobpm/nano-bpm/issues/1334) [nano-bpm#946](https://github.com/nanobpm/nano-bpm/issues/946) [#543](https://github.com/nanobpm/nano-workforce/issues/543) [#866](https://github.com/nanobpm/nano-workforce/issues/866) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#772](https://github.com/nanobpm/nano-workforce/issues/772) [#772](https://github.com/nanobpm/nano-workforce/issues/772) [#461](https://github.com/nanobpm/nano-workforce/issues/461) [#876](https://github.com/nanobpm/nano-workforce/issues/876)

## [0.201.0](https://github.com/nanobpm/nano-workforce/compare/v0.200.9...v0.201.0) (2026-10-06)

### Features

* **convergence:** escalate non-converging same-surface review churn ([#870](https://github.com/nanobpm/nano-workforce/issues/870)) ([#875](https://github.com/nanobpm/nano-workforce/issues/875)) ([307505b](https://github.com/nanobpm/nano-workforce/commit/307505b3e9603129c3ad101b29dc1f10992f038e))

### Bug Fixes

* **delivery-graph:** bind escalation value to emit, fail closed on null gate target, default node SLA ([#876](https://github.com/nanobpm/nano-workforce/issues/876)) ([ff6f3d0](https://github.com/nanobpm/nano-workforce/commit/ff6f3d0f191b641c13e460ac03c8ecfa075026f4)), closes [#872](https://github.com/nanobpm/nano-workforce/issues/872) [#872](https://github.com/nanobpm/nano-workforce/issues/872) [#872](https://github.com/nanobpm/nano-workforce/issues/872) [owner/repo#N](https://github.com/owner/repo/issues/N) [#872](https://github.com/nanobpm/nano-workforce/issues/872) [#872](https://github.com/nanobpm/nano-workforce/issues/872)

## [0.200.9](https://github.com/nanobpm/nano-workforce/compare/v0.200.8...v0.200.9) (2026-10-05)

### Bug Fixes

* **implement-cell:** accurate escalation reason, adopt/retry a claimed completion without delivery ([#869](https://github.com/nanobpm/nano-workforce/issues/869)) ([9d7b3a8](https://github.com/nanobpm/nano-workforce/commit/9d7b3a83a4728ca831c519ffc3ad4eade00cc45e)), closes [#865](https://github.com/nanobpm/nano-workforce/issues/865) [#863](https://github.com/nanobpm/nano-workforce/issues/863) [#865](https://github.com/nanobpm/nano-workforce/issues/865) [#865](https://github.com/nanobpm/nano-workforce/issues/865)

## [0.200.8](https://github.com/nanobpm/nano-workforce/compare/v0.200.7...v0.200.8) (2026-10-05)

### Bug Fixes

* **processes:** bound external agent tasks with an SLA timer boundary (implement-cell, merge-cell, retro) ([#864](https://github.com/nanobpm/nano-workforce/issues/864)) ([0ea4955](https://github.com/nanobpm/nano-workforce/commit/0ea4955cc2ec0fe61fbc81e8d7dcb9e842d29313)), closes [#849](https://github.com/nanobpm/nano-workforce/issues/849) [#849](https://github.com/nanobpm/nano-workforce/issues/849) [#849](https://github.com/nanobpm/nano-workforce/issues/849) [#867](https://github.com/nanobpm/nano-workforce/issues/867) [#868](https://github.com/nanobpm/nano-workforce/issues/868) [#849](https://github.com/nanobpm/nano-workforce/issues/849) [#867](https://github.com/nanobpm/nano-workforce/issues/867) [#868](https://github.com/nanobpm/nano-workforce/issues/868) [#868](https://github.com/nanobpm/nano-workforce/issues/868) [#227](https://github.com/nanobpm/nano-workforce/issues/227) [#868](https://github.com/nanobpm/nano-workforce/issues/868)

## [0.200.7](https://github.com/nanobpm/nano-workforce/compare/v0.200.6...v0.200.7) (2026-10-05)

### Documentation

* **agent-guide:** document the feature-run start endpoint ([#874](https://github.com/nanobpm/nano-workforce/issues/874)) ([faa01f2](https://github.com/nanobpm/nano-workforce/commit/faa01f28da943dcd5fd8695cb18bd8054d08c3f1))

## [0.200.6](https://github.com/nanobpm/nano-workforce/compare/v0.200.5...v0.200.6) (2026-10-04)

### Bug Fixes

* **delivery-graph:** dispatch large graphs without UI timeout or a stranded phantom run ([#853](https://github.com/nanobpm/nano-workforce/issues/853)) ([d1adc47](https://github.com/nanobpm/nano-workforce/commit/d1adc4752690a91cb764ec3a49015f5a46ac7378)), closes [#852](https://github.com/nanobpm/nano-workforce/issues/852) [#852](https://github.com/nanobpm/nano-workforce/issues/852)

## [0.200.5](https://github.com/nanobpm/nano-workforce/compare/v0.200.4...v0.200.5) (2026-10-04)

### Bug Fixes

* don't tell a part-scope node to close its issue; gate commit bodies ([#859](https://github.com/nanobpm/nano-workforce/issues/859)) ([daf36d5](https://github.com/nanobpm/nano-workforce/commit/daf36d57a29f2910b532e6c2b0395d9b938802dc)), closes [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [connective/#N](https://github.com/connective/nano-workforce/issues/N) [owner/beta#12](https://github.com/owner/beta/issues/12) [owner/repo#N](https://github.com/owner/repo/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [issue-#N](https://github.com/nanobpm/issue-/issues/N) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#858](https://github.com/nanobpm/nano-workforce/issues/858) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [owner/repo#N](https://github.com/owner/repo/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#12](https://github.com/nanobpm/nano-workforce/issues/12) [#13](https://github.com/nanobpm/nano-workforce/issues/13) [owner/repo#N](https://github.com/owner/repo/issues/N) [856/#857](https://github.com/856/nano-workforce/issues/857)

## [0.200.4](https://github.com/nanobpm/nano-workforce/compare/v0.200.3...v0.200.4) (2026-10-04)

### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.96.0 ([#862](https://github.com/nanobpm/nano-workforce/issues/862)) ([206375b](https://github.com/nanobpm/nano-workforce/commit/206375ba4eedd4c1f83b1477a543e0cb8262b9cf))

## [0.200.3](https://github.com/nanobpm/nano-workforce/compare/v0.200.2...v0.200.3) (2026-10-04)

### Bug Fixes

* **readiness:** accept a PR URL in the pr probe via the canonical parsePr ([#857](https://github.com/nanobpm/nano-workforce/issues/857)) ([cc194b7](https://github.com/nanobpm/nano-workforce/commit/cc194b74265392a4fbc5c1166e50f8e40068dee5)), closes [/host#N](https://github.com/nanobpm//host/issues/N) [#856](https://github.com/nanobpm/nano-workforce/issues/856) [owner/repo#N](https://github.com/owner/repo/issues/N) [#856](https://github.com/nanobpm/nano-workforce/issues/856) [owner/repo#N](https://github.com/owner/repo/issues/N) [owner/repo#N](https://github.com/owner/repo/issues/N) [owner/github.com#42](https://github.com/owner/github.com/issues/42) [owner/repo#N](https://github.com/owner/repo/issues/N) [owner/github.com#N](https://github.com/owner/github.com/issues/N) [owner/repo#123](https://github.com/owner/repo/issues/123)

## [0.200.2](https://github.com/nanobpm/nano-workforce/compare/v0.200.1...v0.200.2) (2026-10-03)

### Documentation

* **agent-guide:** require repository on every delivery-graph agent node ([#851](https://github.com/nanobpm/nano-workforce/issues/851)) ([d6770ae](https://github.com/nanobpm/nano-workforce/commit/d6770ae2f6acc490e102aecaf0cab17ca5d10119)), closes [#850](https://github.com/nanobpm/nano-workforce/issues/850) [#850](https://github.com/nanobpm/nano-workforce/issues/850) [#505](https://github.com/nanobpm/nano-workforce/issues/505) [#850](https://github.com/nanobpm/nano-workforce/issues/850) [739/#776](https://github.com/739/nano-workforce/issues/776) [#505](https://github.com/nanobpm/nano-workforce/issues/505)

## [0.200.1](https://github.com/nanobpm/nano-workforce/compare/v0.200.0...v0.200.1) (2026-10-03)

### Performance Improvements

* **delivery-graph:** run BPMN autolayout off the main thread (worker_threads) so a large graph cannot freeze the app ([#855](https://github.com/nanobpm/nano-workforce/issues/855)) ([d726bca](https://github.com/nanobpm/nano-workforce/commit/d726bcafd1b8e89484c7231a705f287943633a8a)), closes [#852](https://github.com/nanobpm/nano-workforce/issues/852) [#854](https://github.com/nanobpm/nano-workforce/issues/854)

## [0.200.0](https://github.com/nanobpm/nano-workforce/compare/v0.199.0...v0.200.0) (2026-10-02)

### Features

* **convergence:** local adversarial-review agent pass before Copilot ([#845](https://github.com/nanobpm/nano-workforce/issues/845)) ([3aec0da](https://github.com/nanobpm/nano-workforce/commit/3aec0da99224dd29f43566a9c75a5cf34dbc843a)), closes [#842](https://github.com/nanobpm/nano-workforce/issues/842) [#844](https://github.com/nanobpm/nano-workforce/issues/844) [#844](https://github.com/nanobpm/nano-workforce/issues/844) [#844](https://github.com/nanobpm/nano-workforce/issues/844) [#822](https://github.com/nanobpm/nano-workforce/issues/822)

## [0.199.0](https://github.com/nanobpm/nano-workforce/compare/v0.198.1...v0.199.0) (2026-10-02)

### Features

* **review-round:** fix the bug class + self-review before push; heredoc result examples ([#843](https://github.com/nanobpm/nano-workforce/issues/843)) ([0b2f26f](https://github.com/nanobpm/nano-workforce/commit/0b2f26f817f15191ef530075d34f6131c99e43cb)), closes [#842](https://github.com/nanobpm/nano-workforce/issues/842)

## [0.198.1](https://github.com/nanobpm/nano-workforce/compare/v0.198.0...v0.198.1) (2026-10-02)

### Bug Fixes

* **deps:** update dependency @nanobpm/agentic to ^0.15.0 ([#848](https://github.com/nanobpm/nano-workforce/issues/848)) ([26f731a](https://github.com/nanobpm/nano-workforce/commit/26f731a9d87a50a9a4852dc7dd5bc8b3e61c72c4))

## [0.198.0](https://github.com/nanobpm/nano-workforce/compare/v0.197.0...v0.198.0) (2026-10-02)

### Features

* **ui:** selectable themes (classic / soft / cartoon) ([#841](https://github.com/nanobpm/nano-workforce/issues/841)) ([5eb42e1](https://github.com/nanobpm/nano-workforce/commit/5eb42e17c0157311fde152f1d270dc6d7ff1610c)), closes [#840](https://github.com/nanobpm/nano-workforce/issues/840)

## [0.197.0](https://github.com/nanobpm/nano-workforce/compare/v0.196.0...v0.197.0) (2026-10-01)

### Features

* **pages:** render every list as the card view ([#838](https://github.com/nanobpm/nano-workforce/issues/838)) ([47b9bad](https://github.com/nanobpm/nano-workforce/commit/47b9bad71fe999cd34e298a2c6f36ce796a402bb)), closes [#837](https://github.com/nanobpm/nano-workforce/issues/837)

## [0.196.0](https://github.com/nanobpm/nano-workforce/compare/v0.195.2...v0.196.0) (2026-09-30)

### Features

* **cockpit:** 'Agent' link on active rows opens the cockpit focused on that process ([#834](https://github.com/nanobpm/nano-workforce/issues/834)) ([c9c07a3](https://github.com/nanobpm/nano-workforce/commit/c9c07a3886d065d407260c2dabe2abb410fc7d2d)), closes [#833](https://github.com/nanobpm/nano-workforce/issues/833)

## [0.195.2](https://github.com/nanobpm/nano-workforce/compare/v0.195.1...v0.195.2) (2026-09-30)

### Bug Fixes

* **converge-gate:** gate Copilot ccr-overview-v2 table findings ([#835](https://github.com/nanobpm/nano-workforce/issues/835)) ([#836](https://github.com/nanobpm/nano-workforce/issues/836)) ([8e3c0b6](https://github.com/nanobpm/nano-workforce/commit/8e3c0b690b7a212b0fcd4904b9e50ab7589e5bda))

## [0.195.1](https://github.com/nanobpm/nano-workforce/compare/v0.195.0...v0.195.1) (2026-09-30)

### Bug Fixes

* **service:** commit review/fix-ci/rebase rounds to the PR branch, not a nano/agent-work fallback ([#817](https://github.com/nanobpm/nano-workforce/issues/817)) ([212e0cc](https://github.com/nanobpm/nano-workforce/commit/212e0cc9755d2cbba34ed5f170952a5e6a142729)), closes [jwulf/c8ctl-plugin-nano#231](https://github.com/jwulf/c8ctl-plugin-nano/issues/231) [#776](https://github.com/nanobpm/nano-workforce/issues/776)

## [0.195.0](https://github.com/nanobpm/nano-workforce/compare/v0.194.0...v0.195.0) (2026-09-30)

### Features

* **feature:** add optional human approval before merge ([#827](https://github.com/nanobpm/nano-workforce/issues/827)) ([fea6b54](https://github.com/nanobpm/nano-workforce/commit/fea6b54ee3fd63f0adccd230e45ee46ed9df24f8)), closes [#826](https://github.com/nanobpm/nano-workforce/issues/826) [#826](https://github.com/nanobpm/nano-workforce/issues/826)

## [0.194.0](https://github.com/nanobpm/nano-workforce/compare/v0.193.2...v0.194.0) (2026-09-30)

### Features

* **cockpit:** collapse agent-history turns behind a timestamped heading ([#832](https://github.com/nanobpm/nano-workforce/issues/832)) ([812907d](https://github.com/nanobpm/nano-workforce/commit/812907d13c49dc8a008bb8682d7d58f04c8ba323)), closes [#831](https://github.com/nanobpm/nano-workforce/issues/831)

## [0.193.2](https://github.com/nanobpm/nano-workforce/compare/v0.193.1...v0.193.2) (2026-09-29)

### Bug Fixes

* **convergence:** heal PR rows stuck at status=escalated after escalation answered ([#829](https://github.com/nanobpm/nano-workforce/issues/829)) ([235a004](https://github.com/nanobpm/nano-workforce/commit/235a004f73ec1b27f52b5dfe88e2f2a28c1d99e8)), closes [#642](https://github.com/nanobpm/nano-workforce/issues/642) [#828](https://github.com/nanobpm/nano-workforce/issues/828) [#828](https://github.com/nanobpm/nano-workforce/issues/828) [#828](https://github.com/nanobpm/nano-workforce/issues/828) [#828](https://github.com/nanobpm/nano-workforce/issues/828)

## [0.193.1](https://github.com/nanobpm/nano-workforce/compare/v0.193.0...v0.193.1) (2026-09-28)

### Bug Fixes

* **convergence:** reset round output vars on entry so a no-result round can't re-escalate ([#823](https://github.com/nanobpm/nano-workforce/issues/823)) ([3154918](https://github.com/nanobpm/nano-workforce/commit/3154918f3aeea477733347277ec067c1e0359e84)), closes [nano-coder#35](https://github.com/nanobpm/nano-coder/issues/35) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#822](https://github.com/nanobpm/nano-workforce/issues/822) [#822](https://github.com/nanobpm/nano-workforce/issues/822)

## [0.193.0](https://github.com/nanobpm/nano-workforce/compare/v0.192.0...v0.193.0) (2026-09-28)

### Features

* **agentic:** record harnessProtocol from the presence channel ([#821](https://github.com/nanobpm/nano-workforce/issues/821)) ([304b241](https://github.com/nanobpm/nano-workforce/commit/304b241f8b875bd9eca18da102090b0256b7ead7)), closes [#802](https://github.com/nanobpm/nano-workforce/issues/802) [jwulf/c8ctl-plugin-nano#272](https://github.com/jwulf/c8ctl-plugin-nano/issues/272) [#820](https://github.com/nanobpm/nano-workforce/issues/820)

## [0.192.0](https://github.com/nanobpm/nano-workforce/compare/v0.191.1...v0.192.0) (2026-09-28)

### Features

* **world:** self-heal a no-advance round onto a reachable push-checkpoint ([#819](https://github.com/nanobpm/nano-workforce/issues/819)) ([891add2](https://github.com/nanobpm/nano-workforce/commit/891add2a217042dd2abaa37c8f12b1f1877c89fc)), closes [26/#28](https://github.com/26/nano-workforce/issues/28) [#818](https://github.com/nanobpm/nano-workforce/issues/818) [#818](https://github.com/nanobpm/nano-workforce/issues/818) [#818](https://github.com/nanobpm/nano-workforce/issues/818) [704/#497](https://github.com/704/nano-workforce/issues/497)

## [0.191.1](https://github.com/nanobpm/nano-workforce/compare/v0.191.0...v0.191.1) (2026-09-26)

### Bug Fixes

* **tasks:** show full delivery human-step context and lift an embedded link ([#814](https://github.com/nanobpm/nano-workforce/issues/814)) ([cca3374](https://github.com/nanobpm/nano-workforce/commit/cca33740607f80816504dd2b5c60b785cb1440c6)), closes [#813](https://github.com/nanobpm/nano-workforce/issues/813) [#fragment](https://github.com/nanobpm/nano-workforce/issues/fragment) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#813](https://github.com/nanobpm/nano-workforce/issues/813)

## [0.191.0](https://github.com/nanobpm/nano-workforce/compare/v0.190.0...v0.191.0) (2026-09-23)

### Features

* **delivery-graph:** descriptive compiled node names + <bpmn:documentation> ([#783](https://github.com/nanobpm/nano-workforce/issues/783)) ([9e8be3c](https://github.com/nanobpm/nano-workforce/commit/9e8be3c5b047e501b6fbfd0e6ba82e78f64b2178)), closes [#778](https://github.com/nanobpm/nano-workforce/issues/778) [query/#fragment](https://github.com/query/nano-workforce/issues/fragment) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#releases](https://github.com/nanobpm/nano-workforce/issues/releases) [owner/repo#42](https://github.com/owner/repo/issues/42) [owner/repo#42](https://github.com/owner/repo/issues/42) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#716](https://github.com/nanobpm/nano-workforce/issues/716) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [query/#fragment](https://github.com/query/nano-workforce/issues/fragment) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#releases](https://github.com/nanobpm/nano-workforce/issues/releases) [owner/repo#42](https://github.com/owner/repo/issues/42) [query/#fragment](https://github.com/query/nano-workforce/issues/fragment) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [#778](https://github.com/nanobpm/nano-workforce/issues/778) [query/#fragment](https://github.com/query/nano-workforce/issues/fragment) [query/#fragment](https://github.com/query/nano-workforce/issues/fragment) [#42](https://github.com/nanobpm/nano-workforce/issues/42) [#778-review](https://github.com/nanobpm/nano-workforce/issues/778-review) [#778](https://github.com/nanobpm/nano-workforce/issues/778)

## [0.190.0](https://github.com/nanobpm/nano-workforce/compare/v0.189.3...v0.190.0) (2026-09-21)

### Features

* **ui:** make Convergence auto-merge opt-in ([#752](https://github.com/nanobpm/nano-workforce/issues/752)) ([db18b17](https://github.com/nanobpm/nano-workforce/commit/db18b17ceadc1cccd48e50a12c98d867f657f3d5)), closes [#751](https://github.com/nanobpm/nano-workforce/issues/751)

## [0.189.3](https://github.com/nanobpm/nano-workforce/compare/v0.189.2...v0.189.3) (2026-09-20)

### Bug Fixes

* **feature:** reconcile a COMPLETED feature-run engine instance to terminal (raise-only runs wedge in Active) ([#809](https://github.com/nanobpm/nano-workforce/issues/809)) ([39add8c](https://github.com/nanobpm/nano-workforce/commit/39add8c81f419ef41c7c4596adb1f5ad05c80e5a)), closes [#624](https://github.com/nanobpm/nano-workforce/issues/624) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#808](https://github.com/nanobpm/nano-workforce/issues/808) [#3](https://github.com/nanobpm/nano-workforce/issues/3) [704/#497](https://github.com/704/nano-workforce/issues/497) [503/#704](https://github.com/503/nano-workforce/issues/704) [#810](https://github.com/nanobpm/nano-workforce/issues/810) [#810](https://github.com/nanobpm/nano-workforce/issues/810) [#806](https://github.com/nanobpm/nano-workforce/issues/806)

## [0.189.2](https://github.com/nanobpm/nano-workforce/compare/v0.189.1...v0.189.2) (2026-09-18)

### Bug Fixes

* **poller:** fetch newest GitHub reviews ([#797](https://github.com/nanobpm/nano-workforce/issues/797)) ([c488410](https://github.com/nanobpm/nano-workforce/commit/c488410645d1df55ca5121448364c8f89ed4a7a6)), closes [#793](https://github.com/nanobpm/nano-workforce/issues/793)

## [0.189.1](https://github.com/nanobpm/nano-workforce/compare/v0.189.0...v0.189.1) (2026-09-17)

### Bug Fixes

* **convergence:** persist wait-answer human adjudications so an already-answered question does not re-escalate ([#807](https://github.com/nanobpm/nano-workforce/issues/807)) ([9dfeacd](https://github.com/nanobpm/nano-workforce/commit/9dfeacd4c4dffdbb8da02acf1beb5ea5d62aa1ea)), closes [#800](https://github.com/nanobpm/nano-workforce/issues/800) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#256](https://github.com/nanobpm/nano-workforce/issues/256) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806) [#806](https://github.com/nanobpm/nano-workforce/issues/806)

## [0.189.0](https://github.com/nanobpm/nano-workforce/compare/v0.188.1...v0.189.0) (2026-09-17)

### Features

* **agentic:** gate stale worker harnesses via persisted protocol ([#804](https://github.com/nanobpm/nano-workforce/issues/804)) ([e5ba2c3](https://github.com/nanobpm/nano-workforce/commit/e5ba2c39e0f76a2654099c54e37e0d3a97f20473)), closes [#802](https://github.com/nanobpm/nano-workforce/issues/802) [#802](https://github.com/nanobpm/nano-workforce/issues/802) [#802](https://github.com/nanobpm/nano-workforce/issues/802) [#802](https://github.com/nanobpm/nano-workforce/issues/802) [#802](https://github.com/nanobpm/nano-workforce/issues/802) [#802](https://github.com/nanobpm/nano-workforce/issues/802)

## [0.188.1](https://github.com/nanobpm/nano-workforce/compare/v0.188.0...v0.188.1) (2026-09-17)

### Bug Fixes

* **feature:** reconcile the implement-step result from GitHub before escalating ([#805](https://github.com/nanobpm/nano-workforce/issues/805)) ([7099c31](https://github.com/nanobpm/nano-workforce/commit/7099c31793a6dd4543fddd2494615b166241d302)), closes [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#801](https://github.com/nanobpm/nano-workforce/issues/801)

## [0.188.0](https://github.com/nanobpm/nano-workforce/compare/v0.187.6...v0.188.0) (2026-09-17)

### Features

* **convergence:** bounded agent auto-ack before human escalation on ack-only converge blocks ([#800](https://github.com/nanobpm/nano-workforce/issues/800)) ([be0f7a2](https://github.com/nanobpm/nano-workforce/commit/be0f7a2f04ef768a2acdfdf229131e7158834026)), closes [#789](https://github.com/nanobpm/nano-workforce/issues/789) [Magikcraft/nano-bpm#1199](https://github.com/Magikcraft/nano-bpm/issues/1199) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#787](https://github.com/nanobpm/nano-workforce/issues/787) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [787/#796](https://github.com/787/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [787/#796](https://github.com/787/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796) [#796](https://github.com/nanobpm/nano-workforce/issues/796)

## [0.187.6](https://github.com/nanobpm/nano-workforce/compare/v0.187.5...v0.187.6) (2026-09-16)

### Bug Fixes

* **convergence:** re-solicit on a stale Copilot review instead of re-escalating ([#799](https://github.com/nanobpm/nano-workforce/issues/799)) ([#803](https://github.com/nanobpm/nano-workforce/issues/803)) ([58a99b6](https://github.com/nanobpm/nano-workforce/commit/58a99b6024af6cef37f724f9d50cf6151a6f061c)), closes [#789](https://github.com/nanobpm/nano-workforce/issues/789)

## [0.187.5](https://github.com/nanobpm/nano-workforce/compare/v0.187.4...v0.187.5) (2026-09-15)

### Bug Fixes

* **convergence:** classify husked review rounds and bound-retry the no-progress loop ([#789](https://github.com/nanobpm/nano-workforce/issues/789)) ([faebcdc](https://github.com/nanobpm/nano-workforce/commit/faebcdcaca017fab8d7436a50e3dc09354dc3022)), closes [jwulf/c8ctl-plugin-nano#230](https://github.com/jwulf/c8ctl-plugin-nano/issues/230) [#786](https://github.com/nanobpm/nano-workforce/issues/786) [#786](https://github.com/nanobpm/nano-workforce/issues/786)

## [0.187.4](https://github.com/nanobpm/nano-workforce/compare/v0.187.3...v0.187.4) (2026-09-14)

### Bug Fixes

* raise default review-wait timeout to PT30M ([#792](https://github.com/nanobpm/nano-workforce/issues/792)) ([042573d](https://github.com/nanobpm/nano-workforce/commit/042573dc5e691dc97efebc12da6a63f2cf398c2a)), closes [#783](https://github.com/nanobpm/nano-workforce/issues/783) [#791](https://github.com/nanobpm/nano-workforce/issues/791)

## [0.187.3](https://github.com/nanobpm/nano-workforce/compare/v0.187.2...v0.187.3) (2026-09-14)

### Bug Fixes

* pr-escalation Tasks form no longer renders a blank question field ([#785](https://github.com/nanobpm/nano-workforce/issues/785)) ([eb6bc0e](https://github.com/nanobpm/nano-workforce/commit/eb6bc0e9a677effed0e4d93a3c37033f7819d943)), closes [#767](https://github.com/nanobpm/nano-workforce/issues/767)

## [0.187.2](https://github.com/nanobpm/nano-workforce/compare/v0.187.1...v0.187.2) (2026-09-13)

### Bug Fixes

* **convergence:** key suppressed-advisory acks on line-stable identity ([#788](https://github.com/nanobpm/nano-workforce/issues/788)) ([9b9d124](https://github.com/nanobpm/nano-workforce/commit/9b9d1241dbd725cfe9b8ac88f5a9f5b949dc4fc4)), closes [#787](https://github.com/nanobpm/nano-workforce/issues/787) [#787](https://github.com/nanobpm/nano-workforce/issues/787) [pre-#787](https://github.com/nanobpm/pre-/issues/787) [#787](https://github.com/nanobpm/nano-workforce/issues/787)

## [0.187.1](https://github.com/nanobpm/nano-workforce/compare/v0.187.0...v0.187.1) (2026-09-12)

### Bug Fixes

* **delivery-graph:** emit a deterministic branch.create so agent cells never commit on the base branch ([#781](https://github.com/nanobpm/nano-workforce/issues/781)) ([56f6488](https://github.com/nanobpm/nano-workforce/commit/56f6488344b439a5ac12f5069567facd9519bf66)), closes [#776](https://github.com/nanobpm/nano-workforce/issues/776) [pre-#776](https://github.com/nanobpm/pre-/issues/776) [#776](https://github.com/nanobpm/nano-workforce/issues/776)

## [0.187.0](https://github.com/nanobpm/nano-workforce/compare/v0.186.4...v0.187.0) (2026-09-12)

### Features

* **agentic:** autoSubscribe opt-out marker + single agentDefinition-external convention ([#782](https://github.com/nanobpm/nano-workforce/issues/782)) ([6a0c616](https://github.com/nanobpm/nano-workforce/commit/6a0c616158db7e83ab2479d66677dd652c12f886)), closes [jwulf/c8ctl-plugin-nano#235](https://github.com/jwulf/c8ctl-plugin-nano/issues/235) [#779](https://github.com/nanobpm/nano-workforce/issues/779) [#745](https://github.com/nanobpm/nano-workforce/issues/745)

## [0.186.4](https://github.com/nanobpm/nano-workforce/compare/v0.186.3...v0.186.4) (2026-09-12)

### Bug Fixes

* **agentic:** allow c8ctl GitHub auth for repository provisioning ([#784](https://github.com/nanobpm/nano-workforce/issues/784)) ([323bb05](https://github.com/nanobpm/nano-workforce/commit/323bb05060e63ca57082d42e3bf9c91f63abaa0a)), closes [#770](https://github.com/nanobpm/nano-workforce/issues/770) [#770](https://github.com/nanobpm/nano-workforce/issues/770) [#770](https://github.com/nanobpm/nano-workforce/issues/770)

## [0.186.3](https://github.com/nanobpm/nano-workforce/compare/v0.186.2...v0.186.3) (2026-09-12)

### Bug Fixes

* **app:** redirect standalone /console routes to the engine console ([#780](https://github.com/nanobpm/nano-workforce/issues/780)) ([103e967](https://github.com/nanobpm/nano-workforce/commit/103e967b95191bb04239b5c6a2195913e50b8b9b)), closes [#771](https://github.com/nanobpm/nano-workforce/issues/771)

## [0.186.2](https://github.com/nanobpm/nano-workforce/compare/v0.186.1...v0.186.2) (2026-09-11)

### Bug Fixes

* **merge-loop:** re-poll a 'waiting' mergeability verdict instead of escalating ([#775](https://github.com/nanobpm/nano-workforce/issues/775)) ([4812fe9](https://github.com/nanobpm/nano-workforce/commit/4812fe9689088f21e41ef50ba8f1dbec2093fb23)), closes [#774](https://github.com/nanobpm/nano-workforce/issues/774) [#774](https://github.com/nanobpm/nano-workforce/issues/774) [#774](https://github.com/nanobpm/nano-workforce/issues/774)

## [0.186.1](https://github.com/nanobpm/nano-workforce/compare/v0.186.0...v0.186.1) (2026-09-11)

### Bug Fixes

* delivery-graph human-node Tasks form renders context-free ([#773](https://github.com/nanobpm/nano-workforce/issues/773)) ([91a8065](https://github.com/nanobpm/nano-workforce/commit/91a806566e157257cc264310e18d7df0bba3e350)), closes [#772](https://github.com/nanobpm/nano-workforce/issues/772) [#772](https://github.com/nanobpm/nano-workforce/issues/772)

## [0.186.0](https://github.com/nanobpm/nano-workforce/compare/v0.185.1...v0.186.0) (2026-09-08)

### Features

* **cockpit:** render coherent streaming message blocks in order ([#766](https://github.com/nanobpm/nano-workforce/issues/766)) ([b977927](https://github.com/nanobpm/nano-workforce/commit/b977927df9b3c264d2a34fe450180e168bcbd4b0)), closes [#566](https://github.com/nanobpm/nano-workforce/issues/566) [#757](https://github.com/nanobpm/nano-workforce/issues/757)

## [0.185.1](https://github.com/nanobpm/nano-workforce/compare/v0.185.0...v0.185.1) (2026-09-08)

### Bug Fixes

* **agentic:** capability probe recognises single-package v-prefixed release tags ([#765](https://github.com/nanobpm/nano-workforce/issues/765)) ([79faa67](https://github.com/nanobpm/nano-workforce/commit/79faa676f46882d4e10f3ce0bb70080f40e3e757)), closes [#764](https://github.com/nanobpm/nano-workforce/issues/764)

## [0.185.0](https://github.com/nanobpm/nano-workforce/compare/v0.184.1...v0.185.0) (2026-09-08)

### Features

* **delivery:** auto-inject the producer-completion contract into every agent node's prompt ([#761](https://github.com/nanobpm/nano-workforce/issues/761)) ([3eb90a3](https://github.com/nanobpm/nano-workforce/commit/3eb90a3ed3bca8a5fc8cb542716f9d19fa82a541)), closes [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#551](https://github.com/nanobpm/nano-workforce/issues/551) [#506](https://github.com/nanobpm/nano-workforce/issues/506) [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#760](https://github.com/nanobpm/nano-workforce/issues/760) [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#731](https://github.com/nanobpm/nano-workforce/issues/731)

## [0.184.1](https://github.com/nanobpm/nano-workforce/compare/v0.184.0...v0.184.1) (2026-09-08)

### Bug Fixes

* **delivery:** allow node repositories in staged dispatch form ([#759](https://github.com/nanobpm/nano-workforce/issues/759)) ([a9fb9f6](https://github.com/nanobpm/nano-workforce/commit/a9fb9f672a2b3cd365c191755847a303b906a343)), closes [#758](https://github.com/nanobpm/nano-workforce/issues/758)

## [0.184.0](https://github.com/nanobpm/nano-workforce/compare/v0.183.2...v0.184.0) (2026-09-07)

### Features

* **agent:** consume engine-native AgentInstance/AgentHistory for cockpit history ([#756](https://github.com/nanobpm/nano-workforce/issues/756)) ([555463f](https://github.com/nanobpm/nano-workforce/commit/555463fb4b65f3aaf3aa27a36b518855dddce5b8)), closes [#745](https://github.com/nanobpm/nano-workforce/issues/745) [#747](https://github.com/nanobpm/nano-workforce/issues/747) [#755](https://github.com/nanobpm/nano-workforce/issues/755) [jwulf/c8ctl-plugin-nano#195](https://github.com/jwulf/c8ctl-plugin-nano/issues/195) [#194](https://github.com/nanobpm/nano-workforce/issues/194) [745/#747](https://github.com/745/nano-workforce/issues/747) [#refreshAgentHistory](https://github.com/nanobpm/nano-workforce/issues/refreshAgentHistory) [745/#747](https://github.com/745/nano-workforce/issues/747)

## [0.183.2](https://github.com/nanobpm/nano-workforce/compare/v0.183.1...v0.183.2) (2026-09-07)

### Bug Fixes

* **cockpit:** read transcripts on instance-scoped composeStreamId stream, not job:<jobKey> ([#754](https://github.com/nanobpm/nano-workforce/issues/754)) ([03fabb5](https://github.com/nanobpm/nano-workforce/commit/03fabb57c79c25ac0334bc0bd4a672348e5e507c)), closes [c8ctl-plugin-nano#186](https://github.com/nanobpm/c8ctl-plugin-nano/issues/186) [nano-ide#557](https://github.com/nanobpm/nano-ide/issues/557) [#543](https://github.com/nanobpm/nano-workforce/issues/543) [#738](https://github.com/nanobpm/nano-workforce/issues/738) [#738](https://github.com/nanobpm/nano-workforce/issues/738) [#738](https://github.com/nanobpm/nano-workforce/issues/738) [#543](https://github.com/nanobpm/nano-workforce/issues/543)

## [0.183.1](https://github.com/nanobpm/nano-workforce/compare/v0.183.0...v0.183.1) (2026-09-07)

### Bug Fixes

* **reconcile:** cross-check engine truth before orphaning a vanished instance ([#753](https://github.com/nanobpm/nano-workforce/issues/753)) ([a363fdb](https://github.com/nanobpm/nano-workforce/commit/a363fdbec1fd14641f2c4a2ef2718034a11a1e92)), closes [#630](https://github.com/nanobpm/nano-workforce/issues/630) [#736](https://github.com/nanobpm/nano-workforce/issues/736) [#736](https://github.com/nanobpm/nano-workforce/issues/736) [#736](https://github.com/nanobpm/nano-workforce/issues/736)

## [0.183.0](https://github.com/nanobpm/nano-workforce/compare/v0.182.3...v0.183.0) (2026-09-07)

### Features

* **agent:** mark senior:* tasks as engine-native external AgentTasks ([#748](https://github.com/nanobpm/nano-workforce/issues/748)) ([806eea5](https://github.com/nanobpm/nano-workforce/commit/806eea522490a999747ad4814fc92847dab3a6e4)), closes [#464](https://github.com/nanobpm/nano-workforce/issues/464) [#745](https://github.com/nanobpm/nano-workforce/issues/745) [#746](https://github.com/nanobpm/nano-workforce/issues/746) [#747](https://github.com/nanobpm/nano-workforce/issues/747) [Magikcraft/nano-bpm#1137](https://github.com/Magikcraft/nano-bpm/issues/1137)

## [0.182.3](https://github.com/nanobpm/nano-workforce/compare/v0.182.2...v0.182.3) (2026-09-06)

### Bug Fixes

* cockpit historical transcript replay 404s through console gateway (encoded slash in stream-id path) ([#750](https://github.com/nanobpm/nano-workforce/issues/750)) ([8dd5e61](https://github.com/nanobpm/nano-workforce/commit/8dd5e619d664a50f513347f3b6f090d190495070)), closes [#744](https://github.com/nanobpm/nano-workforce/issues/744) [#744](https://github.com/nanobpm/nano-workforce/issues/744)

## [0.182.2](https://github.com/nanobpm/nano-workforce/compare/v0.182.1...v0.182.2) (2026-09-04)

### Bug Fixes

* **deps:** update dependency @nanobpm/agentic to ^0.13.0 ([#421](https://github.com/nanobpm/nano-workforce/issues/421)) ([569f198](https://github.com/nanobpm/nano-workforce/commit/569f198cdd08423b284d1050fc42cdbb81937472))

## [0.182.1](https://github.com/nanobpm/nano-workforce/compare/v0.182.0...v0.182.1) (2026-09-04)

### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.92.0 ([#573](https://github.com/nanobpm/nano-workforce/issues/573)) ([a7acb21](https://github.com/nanobpm/nano-workforce/commit/a7acb214bc36752149ce8be51a907ff74acb073d))

## [0.182.0](https://github.com/nanobpm/nano-workforce/compare/v0.181.0...v0.182.0) (2026-09-04)

### Features

* stamp each agent node's repository for per-node delivery-graph isolation ([#742](https://github.com/nanobpm/nano-workforce/issues/742)) ([e8dcdfc](https://github.com/nanobpm/nano-workforce/commit/e8dcdfce2122bdb2a7e881a0900ca1f607d6d402)), closes [#739](https://github.com/nanobpm/nano-workforce/issues/739)

## [0.181.0](https://github.com/nanobpm/nano-workforce/compare/v0.180.0...v0.181.0) (2026-09-04)

### Features

* delivery-graph MCP DX — interleaved sequence gates, paginated guide sections, stage-supersede visibility ([#741](https://github.com/nanobpm/nano-workforce/issues/741)) ([6f10e8a](https://github.com/nanobpm/nano-workforce/commit/6f10e8a25721645af4e5f932f2cbaa9ad6025b70)), closes [#740](https://github.com/nanobpm/nano-workforce/issues/740) [#460](https://github.com/nanobpm/nano-workforce/issues/460) [#740](https://github.com/nanobpm/nano-workforce/issues/740)

## [0.180.0](https://github.com/nanobpm/nano-workforce/compare/v0.179.2...v0.180.0) (2026-09-04)

### Features

* **delivery-graph:** gate agent-node completion on producer status + required emits ([#735](https://github.com/nanobpm/nano-workforce/issues/735)) ([a765e93](https://github.com/nanobpm/nano-workforce/commit/a765e937dc16f3b8f9dd1e1dedb489be697435e0)), closes [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#731](https://github.com/nanobpm/nano-workforce/issues/731) [#731](https://github.com/nanobpm/nano-workforce/issues/731)

## [0.179.2](https://github.com/nanobpm/nano-workforce/compare/v0.179.1...v0.179.2) (2026-09-04)

### Code Refactoring

* drop redundant testkit engine-client shim in e2e ([#734](https://github.com/nanobpm/nano-workforce/issues/734)) ([8ea7ccd](https://github.com/nanobpm/nano-workforce/commit/8ea7ccd5c38a2b0e363cac74b126dd86bee0f0b1)), closes [#336](https://github.com/nanobpm/nano-workforce/issues/336)

## [0.179.1](https://github.com/nanobpm/nano-workforce/compare/v0.179.0...v0.179.1) (2026-09-04)

### Bug Fixes

* **tasks:** route Tasks-page completion through the canonical complete-user-task door ([#732](https://github.com/nanobpm/nano-workforce/issues/732)) ([98b59a5](https://github.com/nanobpm/nano-workforce/commit/98b59a5a30fb6c6038466da9ec71fc0557eb72e5)), closes [461/#484](https://github.com/461/nano-workforce/issues/484) [nano-ide#552](https://github.com/nanobpm/nano-ide/issues/552) [#728](https://github.com/nanobpm/nano-workforce/issues/728)

## [0.179.0](https://github.com/nanobpm/nano-workforce/compare/v0.178.5...v0.179.0) (2026-09-04)

### Features

* **fan-out:** require the repository-isolation envelope on fan-out dispatch ([#730](https://github.com/nanobpm/nano-workforce/issues/730)) ([f94425d](https://github.com/nanobpm/nano-workforce/commit/f94425db5d447260a0e4c9f31b120695f8d18a7c)), closes [#729](https://github.com/nanobpm/nano-workforce/issues/729)

## [0.178.5](https://github.com/nanobpm/nano-workforce/compare/v0.178.4...v0.178.5) (2026-09-03)

### Bug Fixes

* **ci:** self-heal a dropped push:main event via a scheduled release gate ([#726](https://github.com/nanobpm/nano-workforce/issues/726)) ([3e09ec5](https://github.com/nanobpm/nano-workforce/commit/3e09ec50b1ebd71c19f5bde3daf3771a660ba5c2)), closes [722/#723](https://github.com/722/nano-workforce/issues/723) [#725](https://github.com/nanobpm/nano-workforce/issues/725)

## [0.178.4](https://github.com/nanobpm/nano-workforce/compare/v0.178.3...v0.178.4) (2026-09-03)

### Bug Fixes

* **mcp:** align session-selfheal e2e with urban 0.90.1 spec-conformant 404/-32001 ([#724](https://github.com/nanobpm/nano-workforce/issues/724)) ([5f54f3c](https://github.com/nanobpm/nano-workforce/commit/5f54f3ce42bbcbf30715bf17829e3f9ddd9cf793)), closes [#715](https://github.com/nanobpm/nano-workforce/issues/715)

## [0.178.3](https://github.com/nanobpm/nano-workforce/compare/v0.178.2...v0.178.3) (2026-09-03)

### Bug Fixes

* **ci:** add manual workflow_dispatch escape hatch to the release pipeline ([#723](https://github.com/nanobpm/nano-workforce/issues/723)) ([4d06f25](https://github.com/nanobpm/nano-workforce/commit/4d06f259aee7a5689844ddd0dfe3f68253c9fc37))
* **ci:** retry OIDC publish when the release publish 401s; reclaim v0.178.3 ([#722](https://github.com/nanobpm/nano-workforce/issues/722)) ([208c02d](https://github.com/nanobpm/nano-workforce/commit/208c02dd1936c70635a5108887f452143a8dbc26))

### Documentation

* refresh stale --version pin example in the upgrade guide ([#721](https://github.com/nanobpm/nano-workforce/issues/721)) ([75dbcec](https://github.com/nanobpm/nano-workforce/commit/75dbcecc93b4adef3bb4d6a05f6010ed44ea74dd))

## [0.178.2](https://github.com/nanobpm/nano-workforce/compare/v0.178.1...v0.178.2) (2026-09-03)

### Bug Fixes

* **ci:** enqueue Renovate @nanobpm/* automerge via the merge queue ([#720](https://github.com/nanobpm/nano-workforce/issues/720)) ([a788c3c](https://github.com/nanobpm/nano-workforce/commit/a788c3cc664ee7324c0706bf5182d180b8a17c0e)), closes [#421](https://github.com/nanobpm/nano-workforce/issues/421)

## [0.178.1](https://github.com/nanobpm/nano-workforce/compare/v0.178.0...v0.178.1) (2026-09-03)

### Bug Fixes

* **mcp:** stage delivery graphs on a layout-free fast path so cold heavy tools don't time out ([#718](https://github.com/nanobpm/nano-workforce/issues/718)) ([c94ab00](https://github.com/nanobpm/nano-workforce/commit/c94ab00f091dbc5e529138e6818365c5794a1e25)), closes [#715](https://github.com/nanobpm/nano-workforce/issues/715) [nanobpm/nano-ide#488](https://github.com/nanobpm/nano-ide/issues/488) [#716](https://github.com/nanobpm/nano-workforce/issues/716) [#716](https://github.com/nanobpm/nano-workforce/issues/716) [#716](https://github.com/nanobpm/nano-workforce/issues/716)

## [0.178.0](https://github.com/nanobpm/nano-workforce/compare/v0.177.0...v0.178.0) (2026-09-03)

### Features

* **mcp:** pin the workforce-visible MCP surface — session self-heal, tractable-surface budget, heavy-tool latency ([#717](https://github.com/nanobpm/nano-workforce/issues/717)) ([de55daa](https://github.com/nanobpm/nano-workforce/commit/de55daa1b5fa134c7fc0e08c96041113fecd1481)), closes [488/#501](https://github.com/488/nano-workforce/issues/501) [#715](https://github.com/nanobpm/nano-workforce/issues/715)

## [0.177.0](https://github.com/nanobpm/nano-workforce/compare/v0.176.1...v0.177.0) (2026-09-02)

### Features

* **agentic:** explicit claim registry drives cockpit jobKeys visibility ([#714](https://github.com/nanobpm/nano-workforce/issues/714)) ([173ae9f](https://github.com/nanobpm/nano-workforce/commit/173ae9f61ec23f1d5807517e24afe62d034de727)), closes [nano-ide#542](https://github.com/nanobpm/nano-ide/issues/542) [#713](https://github.com/nanobpm/nano-workforce/issues/713)

## [0.176.1](https://github.com/nanobpm/nano-workforce/compare/v0.176.0...v0.176.1) (2026-09-02)

### Bug Fixes

* **cancel:** reconcile feature_runs in the app cancel door with a truthful result ([#712](https://github.com/nanobpm/nano-workforce/issues/712)) ([810979b](https://github.com/nanobpm/nano-workforce/commit/810979b3708a247b2ab4ee068c211abd5478363a)), closes [#667](https://github.com/nanobpm/nano-workforce/issues/667) [#705](https://github.com/nanobpm/nano-workforce/issues/705)

## [0.176.0](https://github.com/nanobpm/nano-workforce/compare/v0.175.2...v0.176.0) (2026-09-02)

### Features

* **agentic:** flush durable transcript on a worker phase:close event (fixes truncated tails) ([#711](https://github.com/nanobpm/nano-workforce/issues/711)) ([e02ff9b](https://github.com/nanobpm/nano-workforce/commit/e02ff9b4f8c2b7452dc40b0b8532736c5d418cc0)), closes [#710](https://github.com/nanobpm/nano-workforce/issues/710)

## [0.175.2](https://github.com/nanobpm/nano-workforce/compare/v0.175.1...v0.175.2) (2026-09-02)

### Bug Fixes

* **abandon:** don't let the cancel-check deadlock a shell-less agent ([#678](https://github.com/nanobpm/nano-workforce/issues/678)) ([#709](https://github.com/nanobpm/nano-workforce/issues/709)) ([f5fed93](https://github.com/nanobpm/nano-workforce/commit/f5fed93bdd0e98cbb24f7dff4b0f9a650c235a69)), closes [#76](https://github.com/nanobpm/nano-workforce/issues/76) [#76](https://github.com/nanobpm/nano-workforce/issues/76)

## [0.175.1](https://github.com/nanobpm/nano-workforce/compare/v0.175.0...v0.175.1) (2026-09-02)

### Bug Fixes

* **intake:** route feature-run admission idempotency through derived_status ([#707](https://github.com/nanobpm/nano-workforce/issues/707)) ([eab2c9c](https://github.com/nanobpm/nano-workforce/commit/eab2c9ce3d4b22bad38da62170f13fda647eb21f)), closes [#503](https://github.com/nanobpm/nano-workforce/issues/503) [#503](https://github.com/nanobpm/nano-workforce/issues/503) [#503](https://github.com/nanobpm/nano-workforce/issues/503) [#704](https://github.com/nanobpm/nano-workforce/issues/704)

## [0.175.0](https://github.com/nanobpm/nano-workforce/compare/v0.174.1...v0.175.0) (2026-09-02)

### Features

* **agentic:** engine/poller-owned relay transcript completion (retire the presence heuristic) ([#708](https://github.com/nanobpm/nano-workforce/issues/708)) ([74f42f6](https://github.com/nanobpm/nano-workforce/commit/74f42f6fa3f1b07a6608ccf50979693eecb8ead4)), closes [689/#690](https://github.com/689/nano-workforce/issues/690) [#661](https://github.com/nanobpm/nano-workforce/issues/661) [#691](https://github.com/nanobpm/nano-workforce/issues/691) [#691](https://github.com/nanobpm/nano-workforce/issues/691) [#691](https://github.com/nanobpm/nano-workforce/issues/691) [#unlink](https://github.com/nanobpm/nano-workforce/issues/unlink)

## [0.174.1](https://github.com/nanobpm/nano-workforce/compare/v0.174.0...v0.174.1) (2026-09-02)

### Bug Fixes

* **reconcile:** fold vanished engine instances to orphaned, unwedging inflight runs ([#706](https://github.com/nanobpm/nano-workforce/issues/706)) ([68461da](https://github.com/nanobpm/nano-workforce/commit/68461dae90fba5ab6caaa8eef595e63f3995dc88)), closes [#2](https://github.com/nanobpm/nano-workforce/issues/2) [#630](https://github.com/nanobpm/nano-workforce/issues/630) [#627](https://github.com/nanobpm/nano-workforce/issues/627)

## [0.174.0](https://github.com/nanobpm/nano-workforce/compare/v0.173.0...v0.174.0) (2026-09-02)

### Features

* **merge-loop:** auto-recover PRs evicted from the merge queue by CI failure, not just conflicts ([#703](https://github.com/nanobpm/nano-workforce/issues/703)) ([45a3051](https://github.com/nanobpm/nano-workforce/commit/45a3051e37767195c75940347af7197f999c3d30)), closes [#556](https://github.com/nanobpm/nano-workforce/issues/556) [#702](https://github.com/nanobpm/nano-workforce/issues/702)

## [0.173.0](https://github.com/nanobpm/nano-workforce/compare/v0.172.1...v0.173.0) (2026-09-01)

### Features

* **mcp:** add a deployed "Connect over MCP" console page ([#701](https://github.com/nanobpm/nano-workforce/issues/701)) ([dd2b998](https://github.com/nanobpm/nano-workforce/commit/dd2b99861ec4e2c8d46fc7e69397ac71954cf27c)), closes [#698](https://github.com/nanobpm/nano-workforce/issues/698) [#698](https://github.com/nanobpm/nano-workforce/issues/698) [#699](https://github.com/nanobpm/nano-workforce/issues/699)

## [0.172.1](https://github.com/nanobpm/nano-workforce/compare/v0.172.0...v0.172.1) (2026-09-01)

### Bug Fixes

* **onboarding:** send full ProjectConfig on env write (install.sh Phase 2 HTTP 422) ([#693](https://github.com/nanobpm/nano-workforce/issues/693)) ([cea5a13](https://github.com/nanobpm/nano-workforce/commit/cea5a133fe2e53299432e8f61b81c8eadbf9f1ed)), closes [nanobpm/nano-workforce#692](https://github.com/nanobpm/nano-workforce/issues/692) [#692](https://github.com/nanobpm/nano-workforce/issues/692)

## [0.172.0](https://github.com/nanobpm/nano-workforce/compare/v0.171.11...v0.172.0) (2026-09-01)

### Features

* **service:** emit repository.cloneTimeoutMs in the agent-task envelope ([#697](https://github.com/nanobpm/nano-workforce/issues/697)) ([0d8a358](https://github.com/nanobpm/nano-workforce/commit/0d8a3582769f6561d647563168a8a50d0d54f3df)), closes [#694](https://github.com/nanobpm/nano-workforce/issues/694)

## [0.171.11](https://github.com/nanobpm/nano-workforce/compare/v0.171.10...v0.171.11) (2026-09-01)

### Bug Fixes

* **mcp:** declare x-nano-secret-env on hookSecret so urban_debug_* mutations authorize remotely ([#700](https://github.com/nanobpm/nano-workforce/issues/700)) ([bd46ac6](https://github.com/nanobpm/nano-workforce/commit/bd46ac6e235fc9a13cab27351108cea9570f387b)), closes [#698](https://github.com/nanobpm/nano-workforce/issues/698) [#698](https://github.com/nanobpm/nano-workforce/issues/698) [#698](https://github.com/nanobpm/nano-workforce/issues/698) [pre-#698](https://github.com/nanobpm/pre-/issues/698)

## [0.171.10](https://github.com/nanobpm/nano-workforce/compare/v0.171.9...v0.171.10) (2026-09-01)

### Bug Fixes

* **service:** emit world-restore SHA under harness-read `sha` key ([#696](https://github.com/nanobpm/nano-workforce/issues/696)) ([9794994](https://github.com/nanobpm/nano-workforce/commit/97949948913087c84f79bf0fcaa283c85a7cab0e)), closes [#324](https://github.com/nanobpm/nano-workforce/issues/324) [#695](https://github.com/nanobpm/nano-workforce/issues/695)

## [0.171.9](https://github.com/nanobpm/nano-workforce/compare/v0.171.8...v0.171.9) (2026-09-01)

### Bug Fixes

* **agentic:** spare a still-active job's relay stream on a mid-job reconnect ([#690](https://github.com/nanobpm/nano-workforce/issues/690)) ([e0bb51e](https://github.com/nanobpm/nano-workforce/commit/e0bb51e5cb4a2e1c92f3760a3a4e9c70b8ef3803)), closes [661/#688](https://github.com/661/nano-workforce/issues/688) [#reconcile](https://github.com/nanobpm/nano-workforce/issues/reconcile) [#689](https://github.com/nanobpm/nano-workforce/issues/689) [#689](https://github.com/nanobpm/nano-workforce/issues/689) [#689](https://github.com/nanobpm/nano-workforce/issues/689)

## [0.171.8](https://github.com/nanobpm/nano-workforce/compare/v0.171.7...v0.171.8) (2026-09-01)

### Bug Fixes

* **agentic:** release job⇄worker correlation on terminal lifecycle event ([#688](https://github.com/nanobpm/nano-workforce/issues/688)) ([58dde6c](https://github.com/nanobpm/nano-workforce/commit/58dde6cf1c91f75828c8a38de52fef9409e3484c)), closes [#661](https://github.com/nanobpm/nano-workforce/issues/661) [#544](https://github.com/nanobpm/nano-workforce/issues/544) [#661](https://github.com/nanobpm/nano-workforce/issues/661)

## [0.171.7](https://github.com/nanobpm/nano-workforce/compare/v0.171.6...v0.171.7) (2026-09-01)

### Bug Fixes

* **agentic:** seed repository isolation envelope on delivery-graph agent cells ([#687](https://github.com/nanobpm/nano-workforce/issues/687)) ([8c96a7d](https://github.com/nanobpm/nano-workforce/commit/8c96a7db34a6e389d09d5b9968fbcbc362d85cd5)), closes [#686](https://github.com/nanobpm/nano-workforce/issues/686) [#684](https://github.com/nanobpm/nano-workforce/issues/684) [#685](https://github.com/nanobpm/nano-workforce/issues/685) [#551](https://github.com/nanobpm/nano-workforce/issues/551) [#686](https://github.com/nanobpm/nano-workforce/issues/686)

## [0.171.6](https://github.com/nanobpm/nano-workforce/compare/v0.171.5...v0.171.6) (2026-09-01)

### Bug Fixes

* **agentic:** emit the repository envelope on implementation jobs so they run in an isolated clone ([#685](https://github.com/nanobpm/nano-workforce/issues/685)) ([be98081](https://github.com/nanobpm/nano-workforce/commit/be980818321f18e101d0fbef85b30b75d6a6fd15)), closes [#684](https://github.com/nanobpm/nano-workforce/issues/684)

## [0.171.5](https://github.com/nanobpm/nano-workforce/compare/v0.171.4...v0.171.5) (2026-09-01)

### Performance Improvements

* **agents:** warm the build cache once, then build module-scoped — never a cold `-am` reactor build ([#682](https://github.com/nanobpm/nano-workforce/issues/682)) ([338057b](https://github.com/nanobpm/nano-workforce/commit/338057b7f65cbf4e61cf4d74efaa596b3422532b)), closes [#681](https://github.com/nanobpm/nano-workforce/issues/681)

## [0.171.4](https://github.com/nanobpm/nano-workforce/compare/v0.171.3...v0.171.4) (2026-09-01)

### Bug Fixes

* **cockpit:** remove nested transcript scrollbar inside App-View iframe ([#680](https://github.com/nanobpm/nano-workforce/issues/680)) ([2660f38](https://github.com/nanobpm/nano-workforce/commit/2660f382386665f44308f1e719cee253e81fc891)), closes [#679](https://github.com/nanobpm/nano-workforce/issues/679)

## [0.171.3](https://github.com/nanobpm/nano-workforce/compare/v0.171.2...v0.171.3) (2026-08-31)

### Code Refactoring

* compose implement → implement-cell (feature + plan-fanout) ([#646](https://github.com/nanobpm/nano-workforce/issues/646)) ([#656](https://github.com/nanobpm/nano-workforce/issues/656)) ([caca54e](https://github.com/nanobpm/nano-workforce/commit/caca54e42caf0a1db83a8f15092c7c834e05e81f)), closes [#642](https://github.com/nanobpm/nano-workforce/issues/642) [#360](https://github.com/nanobpm/nano-workforce/issues/360) [#642](https://github.com/nanobpm/nano-workforce/issues/642) [#642](https://github.com/nanobpm/nano-workforce/issues/642)

## [0.171.2](https://github.com/nanobpm/nano-workforce/compare/v0.171.1...v0.171.2) (2026-08-31)

### Bug Fixes

* surface + complete readiness/preflight escalations in the Tasks inbox ([#675](https://github.com/nanobpm/nano-workforce/issues/675)) ([9d874e8](https://github.com/nanobpm/nano-workforce/commit/9d874e889f3155b7887bb48032e39c5f78e33ce3)), closes [#674](https://github.com/nanobpm/nano-workforce/issues/674)

## [0.171.1](https://github.com/nanobpm/nano-workforce/compare/v0.171.0...v0.171.1) (2026-08-31)

### Code Refactoring

* **agentic:** consume @nanobpm/agentic/transcript, drop the duplicated grammar ([#677](https://github.com/nanobpm/nano-workforce/issues/677)) ([8c8d3fc](https://github.com/nanobpm/nano-workforce/commit/8c8d3fc393134862557a65e2aab2dd9e16292c66)), closes [#676](https://github.com/nanobpm/nano-workforce/issues/676)

## [0.171.0](https://github.com/nanobpm/nano-workforce/compare/v0.170.1...v0.171.0) (2026-08-31)

### Features

* **operations:** app-owned POST /actions/cancel door (cancelInstance) ([#671](https://github.com/nanobpm/nano-workforce/issues/671)) ([835afce](https://github.com/nanobpm/nano-workforce/commit/835afcea6be62fc768979b792217ad5cf246d008)), closes [#605](https://github.com/nanobpm/nano-workforce/issues/605) [#667](https://github.com/nanobpm/nano-workforce/issues/667)

## [0.170.1](https://github.com/nanobpm/nano-workforce/compare/v0.170.0...v0.170.1) (2026-08-31)

### Documentation

* **agent-guide:** make the operator guide tool-aware + tool↔curl crosswalk (N1) ([#669](https://github.com/nanobpm/nano-workforce/issues/669)) ([44c5937](https://github.com/nanobpm/nano-workforce/commit/44c5937fb3a1cdaa5a106d67ed16225c35d614f6)), closes [#664](https://github.com/nanobpm/nano-workforce/issues/664) [#666](https://github.com/nanobpm/nano-workforce/issues/666) [#667](https://github.com/nanobpm/nano-workforce/issues/667) [#665](https://github.com/nanobpm/nano-workforce/issues/665) [666/#667](https://github.com/666/nano-workforce/issues/667) [#666](https://github.com/nanobpm/nano-workforce/issues/666) [#667](https://github.com/nanobpm/nano-workforce/issues/667) [#665](https://github.com/nanobpm/nano-workforce/issues/665)

## [0.170.0](https://github.com/nanobpm/nano-workforce/compare/v0.169.0...v0.170.0) (2026-08-31)

### Features

* **api:** add listEscalations read tool + structured openEscalation ([#672](https://github.com/nanobpm/nano-workforce/issues/672)) ([893d39a](https://github.com/nanobpm/nano-workforce/commit/893d39a644cd18102422186b4baddc6779b3510d)), closes [#666](https://github.com/nanobpm/nano-workforce/issues/666) [#666](https://github.com/nanobpm/nano-workforce/issues/666) [#358](https://github.com/nanobpm/nano-workforce/issues/358) [owner/repo#N](https://github.com/owner/repo/issues/N)

## [0.169.0](https://github.com/nanobpm/nano-workforce/compare/v0.168.2...v0.169.0) (2026-08-31)

### Features

* add getPrHistory read tool for PR escalation/round history ([#670](https://github.com/nanobpm/nano-workforce/issues/670)) ([22bd6f9](https://github.com/nanobpm/nano-workforce/commit/22bd6f9d28b891a2b4c157d21bad94cb11af1eb4)), closes [#668](https://github.com/nanobpm/nano-workforce/issues/668)

## [0.168.2](https://github.com/nanobpm/nano-workforce/compare/v0.168.1...v0.168.2) (2026-08-31)

### Bug Fixes

* **deps:** bump @nanobpm/urban-testkit to ^1.0.1 (engine-wasm 0.8.6) ([#663](https://github.com/nanobpm/nano-workforce/issues/663)) ([872f9bc](https://github.com/nanobpm/nano-workforce/commit/872f9bc28b421e7c8a0db2881692c186963636e3)), closes [Magikcraft/nano-bpm#1095](https://github.com/Magikcraft/nano-bpm/issues/1095)

## [0.168.1](https://github.com/nanobpm/nano-workforce/compare/v0.168.0...v0.168.1) (2026-08-31)

### Bug Fixes

* **cockpit:** render the agentic transcript beneath the supply table ([#660](https://github.com/nanobpm/nano-workforce/issues/660)) ([#662](https://github.com/nanobpm/nano-workforce/issues/662)) ([ed2c041](https://github.com/nanobpm/nano-workforce/commit/ed2c041e0e4508e825324ed2b398bf64b5c66c37))

## [0.168.0](https://github.com/nanobpm/nano-workforce/compare/v0.167.4...v0.168.0) (2026-08-31)

### Features

* correlate callActivity child-cell escalations & epic phase via parent/root keys ([#633](https://github.com/nanobpm/nano-workforce/issues/633)) ([#657](https://github.com/nanobpm/nano-workforce/issues/657)) ([22b8674](https://github.com/nanobpm/nano-workforce/commit/22b86746548627921a1bc049b7999eeaa8fb5104)), closes [Magikcraft/nano-bpm#977](https://github.com/Magikcraft/nano-bpm/issues/977) [#464](https://github.com/nanobpm/nano-workforce/issues/464) [#591](https://github.com/nanobpm/nano-workforce/issues/591)

## [0.167.4](https://github.com/nanobpm/nano-workforce/compare/v0.167.3...v0.167.4) (2026-08-31)

### Build System

* **deps:** bump @nanobpm/engine-wasm to 0.8.5 (callActivity propagation parity) ([#651](https://github.com/nanobpm/nano-workforce/issues/651)) ([3d7518d](https://github.com/nanobpm/nano-workforce/commit/3d7518d8291fb1ff4432ef98868a5a67b040af96)), closes [Magikcraft/nano-bpm#1059](https://github.com/Magikcraft/nano-bpm/issues/1059) [Magikcraft/nano-bpm#980](https://github.com/Magikcraft/nano-bpm/issues/980) [Magikcraft/nano-bpm#1086](https://github.com/Magikcraft/nano-bpm/issues/1086) [#1085](https://github.com/nanobpm/nano-workforce/issues/1085) [nano-workforce#632](https://github.com/nanobpm/nano-workforce/issues/632) [nano-workforce#633](https://github.com/nanobpm/nano-workforce/issues/633)

## [0.167.3](https://github.com/nanobpm/nano-workforce/compare/v0.167.2...v0.167.3) (2026-08-31)

### Bug Fixes

* **acknowledge:** gate all four ack ops on read-model ack_open via one shared helper ([#654](https://github.com/nanobpm/nano-workforce/issues/654)) ([#655](https://github.com/nanobpm/nano-workforce/issues/655)) ([598aa80](https://github.com/nanobpm/nano-workforce/commit/598aa80470d307c7499caa26bc9b6137c6daf1fa)), closes [#652](https://github.com/nanobpm/nano-workforce/issues/652)

## [0.167.2](https://github.com/nanobpm/nano-workforce/compare/v0.167.1...v0.167.2) (2026-08-31)

### Bug Fixes

* gate acknowledgePr on the read model's folded status, not the base column ([#653](https://github.com/nanobpm/nano-workforce/issues/653)) ([80446e2](https://github.com/nanobpm/nano-workforce/commit/80446e24af3c62570c041a109eef85eb34f8bb23)), closes [#652](https://github.com/nanobpm/nano-workforce/issues/652)

## [0.167.1](https://github.com/nanobpm/nano-workforce/compare/v0.167.0...v0.167.1) (2026-08-31)

### Bug Fixes

* **delivery-graphs:** honest Preview & Reuse toasts (drop optimistic ✓, ack-or-timeout, bump @nanobpm/urban) ([#645](https://github.com/nanobpm/nano-workforce/issues/645)) ([#650](https://github.com/nanobpm/nano-workforce/issues/650)) ([b9cd357](https://github.com/nanobpm/nano-workforce/commit/b9cd357335fc555224bb35c5043b5d5df9cc273d)), closes [#518](https://github.com/nanobpm/nano-workforce/issues/518) [#518](https://github.com/nanobpm/nano-workforce/issues/518)
* **feature:** reset status to running on answer re-entry to implement-task ([#642](https://github.com/nanobpm/nano-workforce/issues/642)) ([#647](https://github.com/nanobpm/nano-workforce/issues/647)) ([fd636ba](https://github.com/nanobpm/nano-workforce/commit/fd636ba482562269ab64a242c5f29d5c4b1e2020)), closes [#632](https://github.com/nanobpm/nano-workforce/issues/632)

## [0.167.0](https://github.com/nanobpm/nano-workforce/compare/v0.166.0...v0.167.0) (2026-08-31)

### Features

* **active-lists:** uniform active-until-dismissed for PRs, delivery graphs & epics ([#649](https://github.com/nanobpm/nano-workforce/issues/649)) ([9ac7135](https://github.com/nanobpm/nano-workforce/commit/9ac71353335d0c09e9959826d71d5c796e364da1)), closes [#637](https://github.com/nanobpm/nano-workforce/issues/637)

## [0.166.0](https://github.com/nanobpm/nano-workforce/compare/v0.165.0...v0.166.0) (2026-08-31)

### Features

* **cells:** s4 composition — feature/plan-fanout waves as callActivity ([#632](https://github.com/nanobpm/nano-workforce/issues/632)) ([#634](https://github.com/nanobpm/nano-workforce/issues/634)) ([44065ff](https://github.com/nanobpm/nano-workforce/commit/44065ff55ba7637ecaec31a6ef911a8464d65c63)), closes [#631](https://github.com/nanobpm/nano-workforce/issues/631) [#631](https://github.com/nanobpm/nano-workforce/issues/631)

## [0.165.0](https://github.com/nanobpm/nano-workforce/compare/v0.164.0...v0.165.0) (2026-08-31)

### Features

* **overview:** add Dismiss row action to Active Features grid ([#644](https://github.com/nanobpm/nano-workforce/issues/644)) ([cda5962](https://github.com/nanobpm/nano-workforce/commit/cda59628d31a37faf26e3a749b6443b33f532d7d)), closes [#643](https://github.com/nanobpm/nano-workforce/issues/643)

## [0.164.0](https://github.com/nanobpm/nano-workforce/compare/v0.163.3...v0.164.0) (2026-08-31)

### Features

* **merge-loop:** bound wait-mergeable with a timeout + stall probe ([#636](https://github.com/nanobpm/nano-workforce/issues/636)) ([#640](https://github.com/nanobpm/nano-workforce/issues/640)) ([e12dd04](https://github.com/nanobpm/nano-workforce/commit/e12dd0426d0c7b3defe24d339502397b24b9302c))

## [0.163.3](https://github.com/nanobpm/nano-workforce/compare/v0.163.2...v0.163.3) (2026-08-31)

### Bug Fixes

* **overview:** Active Features grid reads the derived read model, not the base-status allowlist ([#639](https://github.com/nanobpm/nano-workforce/issues/639)) ([ed7ddc1](https://github.com/nanobpm/nano-workforce/commit/ed7ddc10c6e99d097e079eb2657e51e572f477df)), closes [#637](https://github.com/nanobpm/nano-workforce/issues/637) [#638](https://github.com/nanobpm/nano-workforce/issues/638)

## [0.163.2](https://github.com/nanobpm/nano-workforce/compare/v0.163.1...v0.163.2) (2026-08-31)

### Build System

* **deps:** bump @nanobpm/urban-testkit to ^1.0.0 (native callActivity in e2e) ([#635](https://github.com/nanobpm/nano-workforce/issues/635)) ([2020817](https://github.com/nanobpm/nano-workforce/commit/2020817a2b5baeec347b2c808212720ab58328cb)), closes [#631](https://github.com/nanobpm/nano-workforce/issues/631) [#591](https://github.com/nanobpm/nano-workforce/issues/591) [nano-ide#503](https://github.com/nanobpm/nano-ide/issues/503) [#607](https://github.com/nanobpm/nano-workforce/issues/607) [nano-ide#503](https://github.com/nanobpm/nano-ide/issues/503) [#607](https://github.com/nanobpm/nano-workforce/issues/607) [#503](https://github.com/nanobpm/nano-workforce/issues/503) [#607](https://github.com/nanobpm/nano-workforce/issues/607) [nano-ide#503](https://github.com/nanobpm/nano-ide/issues/503)

## [0.163.1](https://github.com/nanobpm/nano-workforce/compare/v0.163.0...v0.163.1) (2026-08-30)

### Bug Fixes

* **plan:** taskless plan follows engine liveness, not empty-plan heuristic ([#624](https://github.com/nanobpm/nano-workforce/issues/624)) ([#626](https://github.com/nanobpm/nano-workforce/issues/626)) ([1dbb0d6](https://github.com/nanobpm/nano-workforce/commit/1dbb0d650c955886588a1e4caf3e8af7b150c4ca)), closes [#623](https://github.com/nanobpm/nano-workforce/issues/623) [#623](https://github.com/nanobpm/nano-workforce/issues/623) [#623](https://github.com/nanobpm/nano-workforce/issues/623)

## [0.163.0](https://github.com/nanobpm/nano-workforce/compare/v0.162.2...v0.163.0) (2026-08-30)

### Features

* **reconcile:** engine-reset reconciliation surface for inflight work ([#622](https://github.com/nanobpm/nano-workforce/issues/622)) ([#627](https://github.com/nanobpm/nano-workforce/issues/627)) ([a10ba65](https://github.com/nanobpm/nano-workforce/commit/a10ba650829b15228e35eb45f08ecef98eff69d8)), closes [Magikcraft/nano-bpm#1065](https://github.com/Magikcraft/nano-bpm/issues/1065)

## [0.162.2](https://github.com/nanobpm/nano-workforce/compare/v0.162.1...v0.162.2) (2026-08-30)

### Bug Fixes

* **plan-fanout:** terminate empty plans before the review gate ([#623](https://github.com/nanobpm/nano-workforce/issues/623)) ([#625](https://github.com/nanobpm/nano-workforce/issues/625)) ([02dca9f](https://github.com/nanobpm/nano-workforce/commit/02dca9f02f817bc0c178255a50ef95308318502b)), closes [Magikcraft/nano-bpm#1067](https://github.com/Magikcraft/nano-bpm/issues/1067)

## [0.162.1](https://github.com/nanobpm/nano-workforce/compare/v0.162.0...v0.162.1) (2026-08-30)

### Bug Fixes

* **prompts:** reference prompts by resources-relative id so agents get their base prompt ([#628](https://github.com/nanobpm/nano-workforce/issues/628)) ([084e8f8](https://github.com/nanobpm/nano-workforce/commit/084e8f8f4ad842cc9f9e92c25b4ef80d0b0b66e1)), closes [#241](https://github.com/nanobpm/nano-workforce/issues/241)

## [0.162.0](https://github.com/nanobpm/nano-workforce/compare/v0.161.0...v0.162.0) (2026-08-29)

### Features

* add sequenceIssues intent door for canonical delivery-graph chains ([#618](https://github.com/nanobpm/nano-workforce/issues/618)) ([698f4bf](https://github.com/nanobpm/nano-workforce/commit/698f4bf5b7e873bd1805ea4c671162db7037de5a)), closes [#605](https://github.com/nanobpm/nano-workforce/issues/605) [#610](https://github.com/nanobpm/nano-workforce/issues/610)

## [0.161.0](https://github.com/nanobpm/nano-workforce/compare/v0.160.0...v0.161.0) (2026-08-29)

### Features

* addressable operator guide via getAgentGuide(section?) over MCP ([#615](https://github.com/nanobpm/nano-workforce/issues/615)) ([8d59f54](https://github.com/nanobpm/nano-workforce/commit/8d59f541e25478ff7a076debc053d988f1d79b29)), closes [#611](https://github.com/nanobpm/nano-workforce/issues/611)

## [0.160.0](https://github.com/nanobpm/nano-workforce/compare/v0.159.1...v0.160.0) (2026-08-29)

### Features

* **delivery-graph:** getDeliveryGraphVocabulary read tool — closed vocabulary + wait semantics as structured data (S3) ([#616](https://github.com/nanobpm/nano-workforce/issues/616)) ([8d3e90a](https://github.com/nanobpm/nano-workforce/commit/8d3e90a294f9ed195c5cc1b7a30cffb1799a053a)), closes [nanobpm/nano-workforce#605](https://github.com/nanobpm/nano-workforce/issues/605) [#609](https://github.com/nanobpm/nano-workforce/issues/609)

## [0.159.1](https://github.com/nanobpm/nano-workforce/compare/v0.159.0...v0.159.1) (2026-08-29)

### Bug Fixes

* **delivery-graph:** read-after-write consistency for listStagedProposals (S2) ([#617](https://github.com/nanobpm/nano-workforce/issues/617)) ([bd0246c](https://github.com/nanobpm/nano-workforce/commit/bd0246cc81241041320aa483b0a0789f5e372031)), closes [#608](https://github.com/nanobpm/nano-workforce/issues/608)

## [0.159.0](https://github.com/nanobpm/nano-workforce/compare/v0.158.1...v0.159.0) (2026-08-29)

### Features

* **openapi:** self-contained, $ref-free projected MCP tool schemas (S0) ([#614](https://github.com/nanobpm/nano-workforce/issues/614)) ([2018020](https://github.com/nanobpm/nano-workforce/commit/2018020a290c2f416e703e3584b27f92ccf27753)), closes [#605](https://github.com/nanobpm/nano-workforce/issues/605) [nano-ide#501](https://github.com/nanobpm/nano-ide/issues/501) [503/#504](https://github.com/503/nano-workforce/issues/504) [#606](https://github.com/nanobpm/nano-workforce/issues/606)

## [0.158.1](https://github.com/nanobpm/nano-workforce/compare/v0.158.0...v0.158.1) (2026-08-29)

### Bug Fixes

* **cockpit:** derive relay URL from import.meta.url, not location.host ([#600](https://github.com/nanobpm/nano-workforce/issues/600)) ([#612](https://github.com/nanobpm/nano-workforce/issues/612)) ([69923fa](https://github.com/nanobpm/nano-workforce/commit/69923fad688aaa849302be8a1906dd7c6f938c49))

## [0.158.0](https://github.com/nanobpm/nano-workforce/compare/v0.157.0...v0.158.0) (2026-08-29)

### Features

* **delivery-graph:** converge?/merge? as first-class edge-gated node policy; two-level merge (ADR 0006 S5) ([#604](https://github.com/nanobpm/nano-workforce/issues/604)) ([a880bac](https://github.com/nanobpm/nano-workforce/commit/a880baca513328af01e57cc9bcb5c1c6371a858c)), closes [#592](https://github.com/nanobpm/nano-workforce/issues/592)

## [0.157.0](https://github.com/nanobpm/nano-workforce/compare/v0.156.0...v0.157.0) (2026-08-29)

### Features

* **cells:** shared implement/converge/merge-cell BPMN + feature converge via callActivity (ADR 0006 S4) ([#603](https://github.com/nanobpm/nano-workforce/issues/603)) ([55a727a](https://github.com/nanobpm/nano-workforce/commit/55a727aae09a026a0b82ec4ebc0c7d8137146bcf)), closes [#591](https://github.com/nanobpm/nano-workforce/issues/591)

## [0.156.0](https://github.com/nanobpm/nano-workforce/compare/v0.155.0...v0.156.0) (2026-08-29)

### Features

* **delivery-units:** single (kind, instanceId) dispatch door on delivery_units (ADR 0006 S3) ([#602](https://github.com/nanobpm/nano-workforce/issues/602)) ([f736b4b](https://github.com/nanobpm/nano-workforce/commit/f736b4bfaf838b4b4b000b0b84d76330a05edf7c)), closes [#590](https://github.com/nanobpm/nano-workforce/issues/590)

## [0.155.0](https://github.com/nanobpm/nano-workforce/compare/v0.154.0...v0.155.0) (2026-08-29)

### Features

* **delivery-units:** delivery_units aggregate table (ADR 0006 S2, [#589](https://github.com/nanobpm/nano-workforce/issues/589)) ([#601](https://github.com/nanobpm/nano-workforce/issues/601)) ([6949fc4](https://github.com/nanobpm/nano-workforce/commit/6949fc4d3ee567b95497e43391ba15e9367a88e0))

## [0.154.0](https://github.com/nanobpm/nano-workforce/compare/v0.153.0...v0.154.0) (2026-08-29)

### Features

* **onboarding:** three-state GitHub credential preflight in install.sh ([#599](https://github.com/nanobpm/nano-workforce/issues/599)) ([7e9f592](https://github.com/nanobpm/nano-workforce/commit/7e9f592632fc85cfea9f89843252c0128cec6c8d)), closes [#588](https://github.com/nanobpm/nano-workforce/issues/588)

## [0.153.0](https://github.com/nanobpm/nano-workforce/compare/v0.152.0...v0.153.0) (2026-08-29)

### Features

* **onboarding:** install-script phase 2 — install, scaffold, configure & run the Workforce app ([#598](https://github.com/nanobpm/nano-workforce/issues/598)) ([e86f9ca](https://github.com/nanobpm/nano-workforce/commit/e86f9ca292998481e1fd194859832e9040bf0b51)), closes [nanobpm/nano-workforce#583](https://github.com/nanobpm/nano-workforce/issues/583) [Magikcraft/nano-bpm#1036](https://github.com/Magikcraft/nano-bpm/issues/1036) [#583](https://github.com/nanobpm/nano-workforce/issues/583)

## [0.152.0](https://github.com/nanobpm/nano-workforce/compare/v0.151.1...v0.152.0) (2026-08-28)

### Features

* **onboarding:** one-command install script — hire your coding harnesses and bring up a Nano workforce ([#597](https://github.com/nanobpm/nano-workforce/issues/597)) ([73b840b](https://github.com/nanobpm/nano-workforce/commit/73b840bbb3c602e83d4cac6990e69d0b77ed0344)), closes [jwulf/c8ctl-plugin-nano#117](https://github.com/jwulf/c8ctl-plugin-nano/issues/117) [#576](https://github.com/nanobpm/nano-workforce/issues/576)

## [0.151.1](https://github.com/nanobpm/nano-workforce/compare/v0.151.0...v0.151.1) (2026-08-28)

### Bug Fixes

* **delivery-graph:** read parked human nodes via searchUserTasks until engine projects USER_TASK wait states ([#595](https://github.com/nanobpm/nano-workforce/issues/595)) ([5dfb3fe](https://github.com/nanobpm/nano-workforce/commit/5dfb3fed1b0483c3a110979bd0aa7802ef3b17d2)), closes [#542](https://github.com/nanobpm/nano-workforce/issues/542) [Magikcraft/nano-bpm#1042](https://github.com/Magikcraft/nano-bpm/issues/1042) [nanobpm/nano-workforce#594](https://github.com/nanobpm/nano-workforce/issues/594)

## [0.151.0](https://github.com/nanobpm/nano-workforce/compare/v0.150.4...v0.151.0) (2026-08-28)

### Features

* make Agent Instructions modal MCP-first, skill-as-fallback ([#587](https://github.com/nanobpm/nano-workforce/issues/587)) ([cd2b613](https://github.com/nanobpm/nano-workforce/commit/cd2b613a35c0411ad5000dece36e54b584cffbc7)), closes [#575](https://github.com/nanobpm/nano-workforce/issues/575) [nanobpm/nano-workforce#586](https://github.com/nanobpm/nano-workforce/issues/586)

## [0.150.4](https://github.com/nanobpm/nano-workforce/compare/v0.150.3...v0.150.4) (2026-08-28)

### Documentation

* **agent guide:** document the PT30M wait-gate default and poll bounds in §9 ([#585](https://github.com/nanobpm/nano-workforce/issues/585)) ([3092ae9](https://github.com/nanobpm/nano-workforce/commit/3092ae9c1448c8b540aa62abf58b268e14f3f0ee)), closes [nanobpm/nano-workforce#584](https://github.com/nanobpm/nano-workforce/issues/584)

## [0.150.3](https://github.com/nanobpm/nano-workforce/compare/v0.150.2...v0.150.3) (2026-08-28)

### Bug Fixes

* **compileDeliveryGraph:** key reviewUrl to the request origin ([#577](https://github.com/nanobpm/nano-workforce/issues/577)) ([#581](https://github.com/nanobpm/nano-workforce/issues/581)) ([8c04c95](https://github.com/nanobpm/nano-workforce/commit/8c04c95b9d3617b3d71d28e54a7f24cae54c6e2c))

## [0.150.2](https://github.com/nanobpm/nano-workforce/compare/v0.150.1...v0.150.2) (2026-08-28)

### Bug Fixes

* honour X-Forwarded-Prefix in resolveApiBase so the operator guide baseUrl resolves behind the app-view proxy ([#580](https://github.com/nanobpm/nano-workforce/issues/580)) ([21fdeca](https://github.com/nanobpm/nano-workforce/commit/21fdecac2d7c383cca066fa47950d9b6d28f41fc)), closes [#578](https://github.com/nanobpm/nano-workforce/issues/578)

## [0.150.1](https://github.com/nanobpm/nano-workforce/compare/v0.150.0...v0.150.1) (2026-08-28)

### Bug Fixes

* **startFeature:** thread probePollEvery through the readiness gate ([#579](https://github.com/nanobpm/nano-workforce/issues/579)) ([#582](https://github.com/nanobpm/nano-workforce/issues/582)) ([d8f7739](https://github.com/nanobpm/nano-workforce/commit/d8f773907e1c66292fa6799f70e8d957f6f5f626)), closes [#295](https://github.com/nanobpm/nano-workforce/issues/295)

## [0.150.0](https://github.com/nanobpm/nano-workforce/compare/v0.149.0...v0.150.0) (2026-08-28)

### Features

* adopt Urban MCP surface — x-mcp exclusions, runbook, MCP-first skill ([#575](https://github.com/nanobpm/nano-workforce/issues/575)) ([44e89e4](https://github.com/nanobpm/nano-workforce/commit/44e89e40b6cbff0e4c7de32dad76d35f6d534cc6)), closes [nano-ide#488](https://github.com/nanobpm/nano-ide/issues/488) [nano-ide#488](https://github.com/nanobpm/nano-ide/issues/488) [#567](https://github.com/nanobpm/nano-workforce/issues/567) [#567](https://github.com/nanobpm/nano-workforce/issues/567) [nano-ide#488](https://github.com/nanobpm/nano-ide/issues/488)

## [0.149.0](https://github.com/nanobpm/nano-workforce/compare/v0.148.2...v0.149.0) (2026-08-27)

### Features

* **delivery-graph:** epic 'fully merged' wait kind + dispatch fact-bound wait[pr] targets ([#572](https://github.com/nanobpm/nano-workforce/issues/572)) ([91e9ad8](https://github.com/nanobpm/nano-workforce/commit/91e9ad8f5d1e7079859937e245c01ceb0497be84)), closes [#570](https://github.com/nanobpm/nano-workforce/issues/570) [#548](https://github.com/nanobpm/nano-workforce/issues/548) [#568](https://github.com/nanobpm/nano-workforce/issues/568) [#570](https://github.com/nanobpm/nano-workforce/issues/570) [#568](https://github.com/nanobpm/nano-workforce/issues/568) [#548](https://github.com/nanobpm/nano-workforce/issues/548)

## [0.148.2](https://github.com/nanobpm/nano-workforce/compare/v0.148.1...v0.148.2) (2026-08-27)

### Bug Fixes

* **delivery-graph:** in-DOM confirm for staged Dispatch/Dismiss/Save (App-View sandbox) ([#571](https://github.com/nanobpm/nano-workforce/issues/571)) ([6607399](https://github.com/nanobpm/nano-workforce/commit/6607399d0a172b878e50a05432091d8e97c7e224)), closes [#460](https://github.com/nanobpm/nano-workforce/issues/460) [#569](https://github.com/nanobpm/nano-workforce/issues/569)

## [0.148.1](https://github.com/nanobpm/nano-workforce/compare/v0.148.0...v0.148.1) (2026-08-26)

### Bug Fixes

* **prompts:** stop suggesting Depends-on: for parent-issue linking in feature.md ([#557](https://github.com/nanobpm/nano-workforce/issues/557)) ([3f698ba](https://github.com/nanobpm/nano-workforce/commit/3f698ba2c1ab4f43a154a8bf3f426aa343062ea4)), closes [Magikcraft/nano-bpm#988](https://github.com/Magikcraft/nano-bpm/issues/988) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#555](https://github.com/nanobpm/nano-workforce/issues/555)

## [0.148.0](https://github.com/nanobpm/nano-workforce/compare/v0.147.0...v0.148.0) (2026-08-26)

### Features

* **agentic:** bridge escalate-policy ACP permission requests to the nwf Tasks inbox ([#562](https://github.com/nanobpm/nano-workforce/issues/562)) ([44e5cfb](https://github.com/nanobpm/nano-workforce/commit/44e5cfb3ff262fa50db17466f690b64eb3405e56)), closes [#559](https://github.com/nanobpm/nano-workforce/issues/559) [#setMode](https://github.com/nanobpm/nano-workforce/issues/setMode) [#structuredRegion](https://github.com/nanobpm/nano-workforce/issues/structuredRegion) [#561](https://github.com/nanobpm/nano-workforce/issues/561)

## [0.147.0](https://github.com/nanobpm/nano-workforce/compare/v0.146.0...v0.147.0) (2026-08-26)

### Features

* **cockpit:** rich tool/diff cards + permission prompt mounted into the typed replay path ([#561](https://github.com/nanobpm/nano-workforce/issues/561)) ([4bd04a0](https://github.com/nanobpm/nano-workforce/commit/4bd04a06f12569e418566cb47b8a7bbf053cdb20)), closes [#559](https://github.com/nanobpm/nano-workforce/issues/559) [#setMode](https://github.com/nanobpm/nano-workforce/issues/setMode) [#structuredRegion](https://github.com/nanobpm/nano-workforce/issues/structuredRegion)

## [0.146.0](https://github.com/nanobpm/nano-workforce/compare/v0.145.1...v0.146.0) (2026-08-26)

### Features

* **agentic:** add a permission transcript-event kind (request + resolution) ([#560](https://github.com/nanobpm/nano-workforce/issues/560)) ([722bb96](https://github.com/nanobpm/nano-workforce/commit/722bb962b24c85faf585e598b905bf67a43040d4)), closes [#559](https://github.com/nanobpm/nano-workforce/issues/559)

## [0.145.1](https://github.com/nanobpm/nano-workforce/compare/v0.145.0...v0.145.1) (2026-08-26)

### Bug Fixes

* bound the merge-loop wait-landed wait so a never-enqueued PR escalates ([#556](https://github.com/nanobpm/nano-workforce/issues/556)) ([#558](https://github.com/nanobpm/nano-workforce/issues/558)) ([0e14578](https://github.com/nanobpm/nano-workforce/commit/0e14578e23d3914f8ae82a9fd84280fbc05c6588))

## [0.145.0](https://github.com/nanobpm/nano-workforce/compare/v0.144.0...v0.145.0) (2026-08-25)

### Features

* **stepper:** live element-instance epic-phase projection (S8, [#542](https://github.com/nanobpm/nano-workforce/issues/542)) ([#554](https://github.com/nanobpm/nano-workforce/issues/554)) ([fdc3ccc](https://github.com/nanobpm/nano-workforce/commit/fdc3ccc8ffe3797954c8502385634f7c0937571e)), closes [#464](https://github.com/nanobpm/nano-workforce/issues/464) [#541](https://github.com/nanobpm/nano-workforce/issues/541) [#546](https://github.com/nanobpm/nano-workforce/issues/546) [nano-ide#473](https://github.com/nanobpm/nano-ide/issues/473)

## [0.144.0](https://github.com/nanobpm/nano-workforce/compare/v0.143.0...v0.144.0) (2026-08-25)

### Features

* **stepper:** derived stepper v1 — one pipeline projection for feature + delivery graph ([#541](https://github.com/nanobpm/nano-workforce/issues/541)) ([#546](https://github.com/nanobpm/nano-workforce/issues/546)) ([0aa365a](https://github.com/nanobpm/nano-workforce/commit/0aa365af158df3de3c79f8a42226a2694a75af52)), closes [#540](https://github.com/nanobpm/nano-workforce/issues/540) [#538](https://github.com/nanobpm/nano-workforce/issues/538) [205/#386](https://github.com/205/nano-workforce/issues/386) [#542](https://github.com/nanobpm/nano-workforce/issues/542)

## [0.143.0](https://github.com/nanobpm/nano-workforce/compare/v0.142.0...v0.143.0) (2026-08-25)

### Features

* **delivery-graph:** idempotency preflight on agent nodes ([#551](https://github.com/nanobpm/nano-workforce/issues/551)) ([#552](https://github.com/nanobpm/nano-workforce/issues/552)) ([f16fa6d](https://github.com/nanobpm/nano-workforce/commit/f16fa6d32336fdd025b810ba763403b352986937)), closes [979/#980](https://github.com/979/nano-workforce/issues/980) [#506](https://github.com/nanobpm/nano-workforce/issues/506)

## [0.142.0](https://github.com/nanobpm/nano-workforce/compare/v0.141.0...v0.142.0) (2026-08-25)

### Features

* **delivery-graph:** late-bind converge/wait PR from an emitted `pr` fact ([#548](https://github.com/nanobpm/nano-workforce/issues/548)) ([#550](https://github.com/nanobpm/nano-workforce/issues/550)) ([dbb3aab](https://github.com/nanobpm/nano-workforce/commit/dbb3aabfe8aeaa9951d2ce9f5a2b732eaa99748b))

## [0.141.0](https://github.com/nanobpm/nano-workforce/compare/v0.140.0...v0.141.0) (2026-08-25)

### Features

* **agentic:** key agentic_correlation on elementInstanceKey ([#544](https://github.com/nanobpm/nano-workforce/issues/544)) ([#549](https://github.com/nanobpm/nano-workforce/issues/549)) ([3399597](https://github.com/nanobpm/nano-workforce/commit/33995973f4d207612ba62d6d9c421c40de1bcfba)), closes [nano-ide#473](https://github.com/nanobpm/nano-ide/issues/473)

## [0.140.0](https://github.com/nanobpm/nano-workforce/compare/v0.139.4...v0.140.0) (2026-08-25)

### Features

* **agentic:** emit transcriptUrl as a job-output variable (Stage 0, [#543](https://github.com/nanobpm/nano-workforce/issues/543)) ([#547](https://github.com/nanobpm/nano-workforce/issues/547)) ([26b8410](https://github.com/nanobpm/nano-workforce/commit/26b84105405f283acad35ea4026e247fc92d607c)), closes [#544](https://github.com/nanobpm/nano-workforce/issues/544) [#486](https://github.com/nanobpm/nano-workforce/issues/486) [#486](https://github.com/nanobpm/nano-workforce/issues/486)

## [0.139.4](https://github.com/nanobpm/nano-workforce/compare/v0.139.3...v0.139.4) (2026-08-25)

### Bug Fixes

* **delivery-graph:** honor a wait node's per-node poll.timeoutMs + onTimeout ([#462](https://github.com/nanobpm/nano-workforce/issues/462)) ([#545](https://github.com/nanobpm/nano-workforce/issues/545)) ([f91d456](https://github.com/nanobpm/nano-workforce/commit/f91d4561736e0d7b4bbcaf55a7a4ff61a602b82d)), closes [Magikcraft/nano-bpm#978](https://github.com/Magikcraft/nano-bpm/issues/978)

## [0.139.3](https://github.com/nanobpm/nano-workforce/compare/v0.139.2...v0.139.3) (2026-08-25)

### Documentation

* **adr:** add §4b derived stepper decision to ADR 0006 ([#540](https://github.com/nanobpm/nano-workforce/issues/540)) ([e85d25b](https://github.com/nanobpm/nano-workforce/commit/e85d25be90fb77cd5ea53b5836df68103c2e2f33)), closes [#464](https://github.com/nanobpm/nano-workforce/issues/464) [nano-ide#473](https://github.com/nanobpm/nano-ide/issues/473) [#473](https://github.com/nanobpm/nano-workforce/issues/473) [#473](https://github.com/nanobpm/nano-workforce/issues/473) [#464](https://github.com/nanobpm/nano-workforce/issues/464)

## [0.139.2](https://github.com/nanobpm/nano-workforce/compare/v0.139.1...v0.139.2) (2026-08-24)

### Bug Fixes

* **delivery-graphs:** stop the in-flight grid headers wrapping to 0-width columns ([#538](https://github.com/nanobpm/nano-workforce/issues/538)) ([#539](https://github.com/nanobpm/nano-workforce/issues/539)) ([c52e85b](https://github.com/nanobpm/nano-workforce/commit/c52e85bf38edef680914df0336ff95c98a364059))

## [0.139.1](https://github.com/nanobpm/nano-workforce/compare/v0.139.0...v0.139.1) (2026-08-24)

### Bug Fixes

* **delivery-graphs:** anchor App-View door defaults to import.meta.url ([#536](https://github.com/nanobpm/nano-workforce/issues/536)) ([#537](https://github.com/nanobpm/nano-workforce/issues/537)) ([58cd57e](https://github.com/nanobpm/nano-workforce/commit/58cd57e7f35937a9d1720e2fd4d938f70ce8f304)), closes [#279](https://github.com/nanobpm/nano-workforce/issues/279) [#467](https://github.com/nanobpm/nano-workforce/issues/467) [#279-only](https://github.com/nanobpm/nano-workforce/issues/279-only) [#279](https://github.com/nanobpm/nano-workforce/issues/279) [#279](https://github.com/nanobpm/nano-workforce/issues/279)

## [0.139.0](https://github.com/nanobpm/nano-workforce/compare/v0.138.3...v0.139.0) (2026-08-24)

### Features

* deliver the delivery graph surface epic (dismiss, run history, reusable graph library import/export) ([#534](https://github.com/nanobpm/nano-workforce/issues/534)) ([dcbf4b1](https://github.com/nanobpm/nano-workforce/commit/dcbf4b15e2e78dd4bdecf7b06c8fdf8d3849a9d7)), closes [#519](https://github.com/nanobpm/nano-workforce/issues/519) [#526](https://github.com/nanobpm/nano-workforce/issues/526) [#521](https://github.com/nanobpm/nano-workforce/issues/521)

## [0.138.3](https://github.com/nanobpm/nano-workforce/compare/v0.138.2...v0.138.3) (2026-08-24)

### Bug Fixes

* **epic-detail:** derive plan_wave_tasks.status=merged so a landed slice isn't stranded at "opened" ([#530](https://github.com/nanobpm/nano-workforce/issues/530)) ([#531](https://github.com/nanobpm/nano-workforce/issues/531)) ([3893f7f](https://github.com/nanobpm/nano-workforce/commit/3893f7fe5534a1510b53a489a0aa83630c6207b9))

## [0.138.2](https://github.com/nanobpm/nano-workforce/compare/v0.138.1...v0.138.2) (2026-08-24)

### Documentation

* **agents:** consolidate retro feedback ([#268](https://github.com/nanobpm/nano-workforce/issues/268), [#322](https://github.com/nanobpm/nano-workforce/issues/322), [#449](https://github.com/nanobpm/nano-workforce/issues/449)); drop stale [#415](https://github.com/nanobpm/nano-workforce/issues/415) ([#518](https://github.com/nanobpm/nano-workforce/issues/518)) ([3c47cb2](https://github.com/nanobpm/nano-workforce/commit/3c47cb21d079b6b9f5470abacb0190373208d0ca)), closes [#416](https://github.com/nanobpm/nano-workforce/issues/416) [#887](https://github.com/nanobpm/nano-workforce/issues/887) [#254](https://github.com/nanobpm/nano-workforce/issues/254) [#254](https://github.com/nanobpm/nano-workforce/issues/254) [nano-ide#254](https://github.com/nanobpm/nano-ide/issues/254)

## [0.138.1](https://github.com/nanobpm/nano-workforce/compare/v0.138.0...v0.138.1) (2026-08-24)

### Bug Fixes

* **delivery-graph:** self-diagnosing + resumable capability wait-gate escalation ([#514](https://github.com/nanobpm/nano-workforce/issues/514)) ([#515](https://github.com/nanobpm/nano-workforce/issues/515)) ([b13ae50](https://github.com/nanobpm/nano-workforce/commit/b13ae50bf9638a5eabd12342e9c3d1ba7d70eaab)), closes [#499](https://github.com/nanobpm/nano-workforce/issues/499)

## [0.138.0](https://github.com/nanobpm/nano-workforce/compare/v0.137.0...v0.138.0) (2026-08-24)

### Features

* **delivery-graphs:** split preview from stage + collapsible compose + fix example ([#517](https://github.com/nanobpm/nano-workforce/issues/517)) ([abb4a10](https://github.com/nanobpm/nano-workforce/commit/abb4a10e9a8f7f53be40488d9991a3660a9f7518)), closes [#516](https://github.com/nanobpm/nano-workforce/issues/516) [#460](https://github.com/nanobpm/nano-workforce/issues/460) [#516](https://github.com/nanobpm/nano-workforce/issues/516)

## [0.137.0](https://github.com/nanobpm/nano-workforce/compare/v0.136.0...v0.137.0) (2026-08-24)

### Features

* single-source plan-family read models onto @nanobpm/urban defineRollup/defineReadModel ([#493](https://github.com/nanobpm/nano-workforce/issues/493)) ([#512](https://github.com/nanobpm/nano-workforce/issues/512)) ([2837636](https://github.com/nanobpm/nano-workforce/commit/283763689cc2d0780393efe7c51b09d7c2bef767)), closes [468/#469](https://github.com/468/nano-workforce/issues/469) [#2](https://github.com/nanobpm/nano-workforce/issues/2) [#503](https://github.com/nanobpm/nano-workforce/issues/503)

## [0.136.0](https://github.com/nanobpm/nano-workforce/compare/v0.135.0...v0.136.0) (2026-08-24)

### Features

* **delivery:** agent-node classifier-emit contract so S7 guarded branches fire ([#506](https://github.com/nanobpm/nano-workforce/issues/506)) ([#509](https://github.com/nanobpm/nano-workforce/issues/509)) ([f3acd5b](https://github.com/nanobpm/nano-workforce/commit/f3acd5bd5977fe3b12797f7d1e3acb7d5e67eb8c))

### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.82.0 ([#482](https://github.com/nanobpm/nano-workforce/issues/482)) ([81decc1](https://github.com/nanobpm/nano-workforce/commit/81decc1b8ebd53b2835aaecbb369c5347371ceb3))

## [0.135.0](https://github.com/nanobpm/nano-workforce/compare/v0.134.0...v0.135.0) (2026-08-24)

### Features

* **delivery-graph:** preview DI for agent-staged proposals ([#511](https://github.com/nanobpm/nano-workforce/issues/511)) ([#513](https://github.com/nanobpm/nano-workforce/issues/513)) ([34f0950](https://github.com/nanobpm/nano-workforce/commit/34f0950fdbb7a9eec9e09d6f84cff46de09ea830))

## [0.134.0](https://github.com/nanobpm/nano-workforce/compare/v0.133.1...v0.134.0) (2026-08-24)

### Features

* **delivery-graph:** node timeout PT1H default, submission + per-node override ([#505](https://github.com/nanobpm/nano-workforce/issues/505)) ([#507](https://github.com/nanobpm/nano-workforce/issues/507)) ([96fe961](https://github.com/nanobpm/nano-workforce/commit/96fe96165bb898919f7000002e68cb4ba5a925e9))

## [0.133.1](https://github.com/nanobpm/nano-workforce/compare/v0.133.0...v0.133.1) (2026-08-24)

### Bug Fixes

* **read-model:** migrate remaining terminal-edge readers to derived_status ([#503](https://github.com/nanobpm/nano-workforce/issues/503)) ([#508](https://github.com/nanobpm/nano-workforce/issues/508)) ([663f113](https://github.com/nanobpm/nano-workforce/commit/663f1135a79a14436565f2a6b2320ad62bb0db6b))

## [0.133.0](https://github.com/nanobpm/nano-workforce/compare/v0.132.0...v0.133.0) (2026-08-24)

### Features

* **delivery-graph:** connector `converge`/`converge-merge` target enrolls a PR via submitPr (retire the manual land gate) ([#501](https://github.com/nanobpm/nano-workforce/issues/501)) ([a24562e](https://github.com/nanobpm/nano-workforce/commit/a24562eb12db8e6f81e6f382e94886a537f16378)), closes [#500](https://github.com/nanobpm/nano-workforce/issues/500)

## [0.132.0](https://github.com/nanobpm/nano-workforce/compare/v0.131.1...v0.132.0) (2026-08-24)

### Features

* **lineage:** surface delivery-graph runs as fan-in parent threads ([#504](https://github.com/nanobpm/nano-workforce/issues/504)) ([c62b925](https://github.com/nanobpm/nano-workforce/commit/c62b92556dd8ec21f42bc70ca4eba5455e448343)), closes [#498](https://github.com/nanobpm/nano-workforce/issues/498) [#498](https://github.com/nanobpm/nano-workforce/issues/498)

## [0.131.1](https://github.com/nanobpm/nano-workforce/compare/v0.131.0...v0.131.1) (2026-08-24)

### Bug Fixes

* **delivery-graph:** seed human-task prompt/context so its form is not contextless ([#502](https://github.com/nanobpm/nano-workforce/issues/502)) ([d2991ea](https://github.com/nanobpm/nano-workforce/commit/d2991ea0ec54e36711c27f58b8901ca85b7179e6)), closes [#499](https://github.com/nanobpm/nano-workforce/issues/499) [#499](https://github.com/nanobpm/nano-workforce/issues/499)

## [0.131.0](https://github.com/nanobpm/nano-workforce/compare/v0.130.0...v0.131.0) (2026-08-23)

### Features

* **delivery-graph:** conditional (guarded) edges → exclusive gateways (ADR 0005 S7) ([#495](https://github.com/nanobpm/nano-workforce/issues/495)) ([48e4fc3](https://github.com/nanobpm/nano-workforce/commit/48e4fc3787067c175dbebdfdd81954dc79e0b167)), closes [nanobpm/nano-workforce#492](https://github.com/nanobpm/nano-workforce/issues/492)

### Bug Fixes

* **cockpit:** suppress idle-worker drill + waiting-for-output note (blank terminal) ([#497](https://github.com/nanobpm/nano-workforce/issues/497)) ([a721c45](https://github.com/nanobpm/nano-workforce/commit/a721c450faf0f3b43ee2d03b2eed312122c3b624)), closes [#496](https://github.com/nanobpm/nano-workforce/issues/496)

## [0.130.0](https://github.com/nanobpm/nano-workforce/compare/v0.129.1...v0.130.0) (2026-08-23)

### Features

* **delivery-unit:** one derived delivery-unit status union (ADR 0006, S1) ([#494](https://github.com/nanobpm/nano-workforce/issues/494)) ([47245d3](https://github.com/nanobpm/nano-workforce/commit/47245d37599a2f220c9835672c37656b6b0e6a6d)), closes [#464](https://github.com/nanobpm/nano-workforce/issues/464)

## [0.129.1](https://github.com/nanobpm/nano-workforce/compare/v0.129.0...v0.129.1) (2026-08-23)

### Code Refactoring

* **merge-loop:** sub-process topology + behavioural guards ([#466](https://github.com/nanobpm/nano-workforce/issues/466)) ([#490](https://github.com/nanobpm/nano-workforce/issues/490)) ([ac6f130](https://github.com/nanobpm/nano-workforce/commit/ac6f130d19e545c4d3da23d738c30c1cb6f2b981)), closes [Magikcraft/nano-bpm#971](https://github.com/Magikcraft/nano-bpm/issues/971)

# [0.129.0](https://github.com/nanobpm/nano-workforce/compare/v0.128.0...v0.129.0) (2026-08-23)


### Features

* adopt ADR-0065 derived instanceTracking read-models (urban 0.81.0) ([#489](https://github.com/nanobpm/nano-workforce/issues/489)) ([ce25501](https://github.com/nanobpm/nano-workforce/commit/ce255013b383eb4d593526c5f34e74aaab535d25)), closes [#318](https://github.com/nanobpm/nano-workforce/issues/318) [nano-workforce#422](https://github.com/nano-workforce/issues/422) [#76](https://github.com/nanobpm/nano-workforce/issues/76)

# [0.128.0](https://github.com/nanobpm/nano-workforce/compare/v0.127.0...v0.128.0) (2026-08-23)


### Features

* **cockpit:** release worker correlation on job end + durable attribution + worker detail history page ([#488](https://github.com/nanobpm/nano-workforce/issues/488)) ([51c1a53](https://github.com/nanobpm/nano-workforce/commit/51c1a539535d6d65177aa4e2e46ff3ce390bec18)), closes [#232](https://github.com/nanobpm/nano-workforce/issues/232)

# [0.127.0](https://github.com/nanobpm/nano-workforce/compare/v0.126.0...v0.127.0) (2026-08-23)


### Features

* **tasks:** collapse Tasks page to one user_tasks list, complete via engine forms ([#461](https://github.com/nanobpm/nano-workforce/issues/461)) ([#484](https://github.com/nanobpm/nano-workforce/issues/484)) ([bbc0745](https://github.com/nanobpm/nano-workforce/commit/bbc0745ddc7b5f79cfee5096dfbd07cf29ea0f38)), closes [nano-ide#457](https://github.com/nano-ide/issues/457) [#445](https://github.com/nanobpm/nano-workforce/issues/445) [#458](https://github.com/nanobpm/nano-workforce/issues/458)

# [0.126.0](https://github.com/nanobpm/nano-workforce/compare/v0.125.0...v0.126.0) (2026-08-23)


### Features

* **delivery-graphs:** preview a staged proposal's generated DI, zero deploy ([#469](https://github.com/nanobpm/nano-workforce/issues/469)) ([c275d72](https://github.com/nanobpm/nano-workforce/commit/c275d7279d8a46d1ca8ce82e366016ca7ef0a22f)), closes [Magikcraft/nano-bpm#972](https://github.com/Magikcraft/nano-bpm/issues/972)

# [0.125.0](https://github.com/nanobpm/nano-workforce/compare/v0.124.0...v0.125.0) (2026-08-23)


### Features

* **read-model:** declare feature_read_model once via Urban defineReadModel (ADR-0065 step 2) ([#472](https://github.com/nanobpm/nano-workforce/issues/472)) ([6424efb](https://github.com/nanobpm/nano-workforce/commit/6424efbeabec60366567e218f12edd996bb96780)), closes [#422](https://github.com/nanobpm/nano-workforce/issues/422)

# [0.124.0](https://github.com/nanobpm/nano-workforce/compare/v0.123.2...v0.124.0) (2026-08-23)


### Bug Fixes

* **cockpit:** anchor supply/transcript endpoints to import.meta.url so the shell finds the API ([#468](https://github.com/nanobpm/nano-workforce/issues/468)) ([4ff4b99](https://github.com/nanobpm/nano-workforce/commit/4ff4b99767b915902be19cdecd5973c1ce6efc4c)), closes [279/#280](https://github.com/nanobpm/nano-workforce/issues/280) [#467](https://github.com/nanobpm/nano-workforce/issues/467)
* **migrations:** grandfather prefix 075 collision to unblock main + releases ([#471](https://github.com/nanobpm/nano-workforce/issues/471)) ([508194e](https://github.com/nanobpm/nano-workforce/commit/508194e7be0f58ba3f12d2b67d4d6212d243c609)), closes [#458](https://github.com/nanobpm/nano-workforce/issues/458) [460/#463](https://github.com/nanobpm/nano-workforce/issues/463) [#357](https://github.com/nanobpm/nano-workforce/issues/357) [#470](https://github.com/nanobpm/nano-workforce/issues/470)


### Features

* **delivery-graph:** make dispatch operator-only ([#460](https://github.com/nanobpm/nano-workforce/issues/460)) ([#463](https://github.com/nanobpm/nano-workforce/issues/463)) ([cd6d2b8](https://github.com/nanobpm/nano-workforce/commit/cd6d2b819b32c5c7daf047dbb6e077a26d4b09e6))

## [0.123.2](https://github.com/nanobpm/nano-workforce/compare/v0.123.1...v0.123.2) (2026-08-22)


### Bug Fixes

* **merge:** make draft PRs a first-class not-landable verdict ([#454](https://github.com/nanobpm/nano-workforce/issues/454)) ([#455](https://github.com/nanobpm/nano-workforce/issues/455)) ([d684086](https://github.com/nanobpm/nano-workforce/commit/d684086748c840fe6a77fd7d86c5cdecbf8bfe2a))
* **read-model:** derive feature attention badge from open user tasks, not sticky status ([#458](https://github.com/nanobpm/nano-workforce/issues/458)) ([496971d](https://github.com/nanobpm/nano-workforce/commit/496971dba95f19857d659e5a9d7fa56085d932fa)), closes [#439](https://github.com/nanobpm/nano-workforce/issues/439) [#448](https://github.com/nanobpm/nano-workforce/issues/448) [#422](https://github.com/nanobpm/nano-workforce/issues/422) [#422](https://github.com/nanobpm/nano-workforce/issues/422)
* **tasks:** scan running delivery-graph runs in the typed-seam fallback so human gates surface without raw-REST ([#457](https://github.com/nanobpm/nano-workforce/issues/457)) ([9e82d37](https://github.com/nanobpm/nano-workforce/commit/9e82d37a101d532de447c6ca0bf64bd3d9a3bee7)), closes [#443](https://github.com/nanobpm/nano-workforce/issues/443) [#442](https://github.com/nanobpm/nano-workforce/issues/442)

## [0.123.1](https://github.com/nanobpm/nano-workforce/compare/v0.123.0...v0.123.1) (2026-08-22)


### Bug Fixes

* **readiness:** inject deterministic exec in readiness-gate e2e ([#450](https://github.com/nanobpm/nano-workforce/issues/450)) ([#452](https://github.com/nanobpm/nano-workforce/issues/452)) ([5597d2a](https://github.com/nanobpm/nano-workforce/commit/5597d2aaacf361677fcc54ef277d05345eff8446)), closes [nano-ide#446](https://github.com/nano-ide/issues/446)

# [0.123.0](https://github.com/nanobpm/nano-workforce/compare/v0.122.0...v0.123.0) (2026-08-22)


### Features

* derive feature/epic display projections as SQL VIEWs ([#439](https://github.com/nanobpm/nano-workforce/issues/439)) ([#448](https://github.com/nanobpm/nano-workforce/issues/448)) ([5c79718](https://github.com/nanobpm/nano-workforce/commit/5c797184e65250afea1224bb6227d4cb7687ce8b)), closes [#412](https://github.com/nanobpm/nano-workforce/issues/412) [#412](https://github.com/nanobpm/nano-workforce/issues/412) [#412](https://github.com/nanobpm/nano-workforce/issues/412)

# [0.122.0](https://github.com/nanobpm/nano-workforce/compare/v0.121.0...v0.122.0) (2026-08-22)


### Features

* retire worker-maintained projection write-paths for SQL VIEWs ([#412](https://github.com/nanobpm/nano-workforce/issues/412)) ([#446](https://github.com/nanobpm/nano-workforce/issues/446)) ([d3ac2d9](https://github.com/nanobpm/nano-workforce/commit/d3ac2d91dee8180f83f22bdcb04a167e83b3bde5)), closes [436/#437](https://github.com/nanobpm/nano-workforce/issues/437) [#438](https://github.com/nanobpm/nano-workforce/issues/438) [#436](https://github.com/nanobpm/nano-workforce/issues/436) [#437](https://github.com/nanobpm/nano-workforce/issues/437)

# [0.121.0](https://github.com/nanobpm/nano-workforce/compare/v0.120.2...v0.121.0) (2026-08-22)


### Features

* **delivery-graphs:** surface the compile preview in the console (compose → preview → dispatch) ([#445](https://github.com/nanobpm/nano-workforce/issues/445)) ([eb8bc7a](https://github.com/nanobpm/nano-workforce/commit/eb8bc7a609f894ddf83248bf356ab18864f63b62)), closes [#279](https://github.com/nanobpm/nano-workforce/issues/279) [#441](https://github.com/nanobpm/nano-workforce/issues/441)

## [0.120.2](https://github.com/nanobpm/nano-workforce/compare/v0.120.1...v0.120.2) (2026-08-22)


### Bug Fixes

* **delivery-graph:** attach DI to compiled BPMN via layoutBpmn ([#440](https://github.com/nanobpm/nano-workforce/issues/440)) ([#444](https://github.com/nanobpm/nano-workforce/issues/444)) ([ed87208](https://github.com/nanobpm/nano-workforce/commit/ed87208e3c4d941a88a36ec5cad6c2661e15d587)), closes [#34](https://github.com/nanobpm/nano-workforce/issues/34)
* **tasks:** surface delivery-graph human gates in the Tasks inbox ([#442](https://github.com/nanobpm/nano-workforce/issues/442)) ([#443](https://github.com/nanobpm/nano-workforce/issues/443)) ([a550e77](https://github.com/nanobpm/nano-workforce/commit/a550e7730fe496f34e1a1017fb84d448a2840f15))

## [0.120.1](https://github.com/nanobpm/nano-workforce/compare/v0.120.0...v0.120.1) (2026-08-22)


### Bug Fixes

* **readiness:** make pr.readiness-probe single-shot; engine owns retry cadence ([#428](https://github.com/nanobpm/nano-workforce/issues/428)) ([#429](https://github.com/nanobpm/nano-workforce/issues/429)) ([07db031](https://github.com/nanobpm/nano-workforce/commit/07db031f0d5e3f63ff47ffa51583bdef3012a2ab))

# [0.120.0](https://github.com/nanobpm/nano-workforce/compare/v0.119.0...v0.120.0) (2026-08-22)


### Features

* **lineage:** derive view-expressible lineage_threads columns via SQL VIEW ([#437](https://github.com/nanobpm/nano-workforce/issues/437)) ([f25c824](https://github.com/nanobpm/nano-workforce/commit/f25c824bf9c72c3757a58794065a5c86b208dbe0)), closes [nano-ide#424](https://github.com/nano-ide/issues/424) [nanobpm/nano-workforce#412](https://github.com/nanobpm/nano-workforce/issues/412)
* **velocity:** back merged-per-day with a SQL VIEW, repoint Velocity page ([#412](https://github.com/nanobpm/nano-workforce/issues/412)) ([#436](https://github.com/nanobpm/nano-workforce/issues/436)) ([5be81e4](https://github.com/nanobpm/nano-workforce/commit/5be81e466f2593622ae837d6e63b00f0287c305d)), closes [nano-ide#424](https://github.com/nano-ide/issues/424) [#411](https://github.com/nanobpm/nano-workforce/issues/411) [#361](https://github.com/nanobpm/nano-workforce/issues/361)

# [0.119.0](https://github.com/nanobpm/nano-workforce/compare/v0.118.2...v0.119.0) (2026-08-22)


### Features

* **epic-detail:** wave visualization + task→representation links ([#411](https://github.com/nanobpm/nano-workforce/issues/411)) ([#434](https://github.com/nanobpm/nano-workforce/issues/434)) ([cff11fe](https://github.com/nanobpm/nano-workforce/commit/cff11febc30c1fbe08ea385ef5cf36fae0ff2fe7)), closes [nano-ide#424](https://github.com/nano-ide/issues/424)

## [0.118.2](https://github.com/nanobpm/nano-workforce/compare/v0.118.1...v0.118.2) (2026-08-21)


### Bug Fixes

* **deps:** update dependency @nanobpm/urban to ^0.75.0 ([#427](https://github.com/nanobpm/nano-workforce/issues/427)) ([ac52457](https://github.com/nanobpm/nano-workforce/commit/ac52457c9c07ab951ae1ed415cb62fed60df9e4e))

## [0.118.1](https://github.com/nanobpm/nano-workforce/compare/v0.118.0...v0.118.1) (2026-08-21)


### Bug Fixes

* **ci:** gate releases on green CI and drop perma-red gen:check ([#424](https://github.com/nanobpm/nano-workforce/issues/424)) ([a57746b](https://github.com/nanobpm/nano-workforce/commit/a57746bafa264bf480eb8053cc2e133aa450f8b7))
* **release:** use jq -s to slurp check-runs; gh --slurp rejects --jq ([#425](https://github.com/nanobpm/nano-workforce/issues/425)) ([d5c3fce](https://github.com/nanobpm/nano-workforce/commit/d5c3fce2652f0b275a5d71d6c8e45e47c403a289))

# [0.118.0](https://github.com/nanobpm/nano-workforce/compare/v0.117.0...v0.118.0) (2026-08-21)


### Features

* **delivery-graphs:** human-facing Delivery Graphs UI surface ([#386](https://github.com/nanobpm/nano-workforce/issues/386)) ([#418](https://github.com/nanobpm/nano-workforce/issues/418)) ([3e5877d](https://github.com/nanobpm/nano-workforce/commit/3e5877d2e9f7dc4c7d7934b556e4eefd93685f0f)), closes [#405](https://github.com/nanobpm/nano-workforce/issues/405) [#397](https://github.com/nanobpm/nano-workforce/issues/397) [#374](https://github.com/nanobpm/nano-workforce/issues/374)

# [0.117.0](https://github.com/nanobpm/nano-workforce/compare/v0.116.0...v0.117.0) (2026-08-21)


### Features

* **delivery-graph:** gated startDeliveryGraph dispatch door (ADR 0005 S5) ([#405](https://github.com/nanobpm/nano-workforce/issues/405)) ([dc7c78e](https://github.com/nanobpm/nano-workforce/commit/dc7c78e03ef1a3a8cfb70e4e51b721a4419c8962)), closes [#380](https://github.com/nanobpm/nano-workforce/issues/380)

# [0.116.0](https://github.com/nanobpm/nano-workforce/compare/v0.115.0...v0.116.0) (2026-08-20)


### Features

* replace deterministic scope regex with a scope-integrity agent classifier ([#403](https://github.com/nanobpm/nano-workforce/issues/403)) ([588b869](https://github.com/nanobpm/nano-workforce/commit/588b8699ea738ff0772f23d68bc051e8ff417d49)), closes [#395](https://github.com/nanobpm/nano-workforce/issues/395) [#395](https://github.com/nanobpm/nano-workforce/issues/395) [#395](https://github.com/nanobpm/nano-workforce/issues/395) [398/#399](https://github.com/nanobpm/nano-workforce/issues/399) [#395](https://github.com/nanobpm/nano-workforce/issues/395) [#395](https://github.com/nanobpm/nano-workforce/issues/395) [#395](https://github.com/nanobpm/nano-workforce/issues/395)

# [0.115.0](https://github.com/nanobpm/nano-workforce/compare/v0.114.1...v0.115.0) (2026-08-20)


### Features

* **engine:** startup preflight + canonical engine address resolution ([#391](https://github.com/nanobpm/nano-workforce/issues/391)) ([#404](https://github.com/nanobpm/nano-workforce/issues/404)) ([16fcb71](https://github.com/nanobpm/nano-workforce/commit/16fcb711f190341f03fd84914fa66c1ee704b78c)), closes [Magikcraft/nano-bpm#940](https://github.com/Magikcraft/nano-bpm/issues/940)

## [0.114.1](https://github.com/nanobpm/nano-workforce/compare/v0.114.0...v0.114.1) (2026-08-20)


### Bug Fixes

* **convergence-loop:** give the scope-integrity gate a human-override door ([#395](https://github.com/nanobpm/nano-workforce/issues/395)) ([#401](https://github.com/nanobpm/nano-workforce/issues/401)) ([23f8354](https://github.com/nanobpm/nano-workforce/commit/23f83541c57b3474b36a92baa1d88bdd6535df9b))

# [0.114.0](https://github.com/nanobpm/nano-workforce/compare/v0.113.0...v0.114.0) (2026-08-20)


### Features

* **delivery-graphs:** integration runner deploys a compiled delivery graph as an engine-native process ([#397](https://github.com/nanobpm/nano-workforce/issues/397)) ([4ae2394](https://github.com/nanobpm/nano-workforce/commit/4ae239412194bfd346cde3213b15d17fad487bbc)), closes [#379](https://github.com/nanobpm/nano-workforce/issues/379)

# [0.113.0](https://github.com/nanobpm/nano-workforce/compare/v0.112.0...v0.113.0) (2026-08-20)


### Features

* **delivery-graph:** `human` node as a scheduled user task that emits a typed fact (ADR 0005 S3) ([#389](https://github.com/nanobpm/nano-workforce/issues/389)) ([2266f9c](https://github.com/nanobpm/nano-workforce/commit/2266f9c36f194a7b1bfa995925968353131040e4)), closes [#378](https://github.com/nanobpm/nano-workforce/issues/378)

# [0.112.0](https://github.com/nanobpm/nano-workforce/compare/v0.111.1...v0.112.0) (2026-08-20)


### Features

* **plan-fanout:** implement-stage escalation net + Tasks-inbox projection ([#358](https://github.com/nanobpm/nano-workforce/issues/358), [#360](https://github.com/nanobpm/nano-workforce/issues/360)) ([#387](https://github.com/nanobpm/nano-workforce/issues/387)) ([c884074](https://github.com/nanobpm/nano-workforce/commit/c884074ca9266d5a17c44d3a1286bb667b43a73a))

## [0.111.1](https://github.com/nanobpm/nano-workforce/compare/v0.111.0...v0.111.1) (2026-08-20)


### Bug Fixes

* **merge:** gate red declared-required checks in classifyMergeability ([#393](https://github.com/nanobpm/nano-workforce/issues/393)) ([f40412a](https://github.com/nanobpm/nano-workforce/commit/f40412a07a51f3274a30274f266a099e3036741a)), closes [#392](https://github.com/nanobpm/nano-workforce/issues/392) [#348](https://github.com/nanobpm/nano-workforce/issues/348)

# [0.111.0](https://github.com/nanobpm/nano-workforce/compare/v0.110.0...v0.111.0) (2026-08-20)


### Features

* **readiness:** add pr/merge-state ReadinessProbe kind (ADR 0005 S2) ([#385](https://github.com/nanobpm/nano-workforce/issues/385)) ([860e031](https://github.com/nanobpm/nano-workforce/commit/860e03134b428c73426621acb14ccd9a3ab94149)), closes [#258](https://github.com/nanobpm/nano-workforce/issues/258) [owner/repo#N](https://github.com/owner/repo/issues/N) [#377](https://github.com/nanobpm/nano-workforce/issues/377) [owner/repo#N](https://github.com/owner/repo/issues/N)

# [0.110.0](https://github.com/nanobpm/nano-workforce/compare/v0.109.0...v0.110.0) (2026-08-20)


### Features

* DeliveryGraph JSON contract + pure validator (ADR 0005 S0) ([#384](https://github.com/nanobpm/nano-workforce/issues/384)) ([ae85e1a](https://github.com/nanobpm/nano-workforce/commit/ae85e1af220844f961f6161d4f676aa289d86693)), closes [#375](https://github.com/nanobpm/nano-workforce/issues/375) [#227](https://github.com/nanobpm/nano-workforce/issues/227)

# [0.109.0](https://github.com/nanobpm/nano-workforce/compare/v0.108.0...v0.109.0) (2026-08-20)


### Features

* **skill:** add nano-workforce operator bootstrap skill ([#382](https://github.com/nanobpm/nano-workforce/issues/382)) ([ef6701f](https://github.com/nanobpm/nano-workforce/commit/ef6701f4df76bcfc762ddec20d745bf5edd0ec1b))

# [0.108.0](https://github.com/nanobpm/nano-workforce/compare/v0.107.2...v0.108.0) (2026-08-20)


### Features

* **derivation-parity:** un-park retro to full whole-model parity ([#372](https://github.com/nanobpm/nano-workforce/issues/372)) ([1320838](https://github.com/nanobpm/nano-workforce/commit/1320838251646258ec2151a547ed2b5573ce1168)), closes [nano-ide#405](https://github.com/nano-ide/issues/405) [355/#356](https://github.com/nanobpm/nano-workforce/issues/356) [#371](https://github.com/nanobpm/nano-workforce/issues/371)

## [0.107.2](https://github.com/nanobpm/nano-workforce/compare/v0.107.1...v0.107.2) (2026-08-20)


### Bug Fixes

* **ci:** close the merge-skew failure class — re-check whole-repo invariants on the post-merge state ([#367](https://github.com/nanobpm/nano-workforce/issues/367)) ([62f5214](https://github.com/nanobpm/nano-workforce/commit/62f5214961cdb82a708d7cc08acecbf5eecf25ed)), closes [#359](https://github.com/nanobpm/nano-workforce/issues/359) [#365](https://github.com/nanobpm/nano-workforce/issues/365) [#366](https://github.com/nanobpm/nano-workforce/issues/366)

## [0.107.1](https://github.com/nanobpm/nano-workforce/compare/v0.107.0...v0.107.1) (2026-08-20)


### Bug Fixes

* **merge-loop:** converge PRs merged/closed out-of-band at every merge-stage wait ([#370](https://github.com/nanobpm/nano-workforce/issues/370)) ([c673c82](https://github.com/nanobpm/nano-workforce/commit/c673c823b6ed5dde5710c4cb677f7c6f01ae59de)), closes [nanobpm/nano-workforce#368](https://github.com/nanobpm/nano-workforce/issues/368)

# [0.107.0](https://github.com/nanobpm/nano-workforce/compare/v0.106.3...v0.107.0) (2026-08-20)


### Features

* port nwf models to defineFlow (S5, [#320](https://github.com/nanobpm/nano-workforce/issues/320)) ([#353](https://github.com/nanobpm/nano-workforce/issues/353)) ([c0b2d9d](https://github.com/nanobpm/nano-workforce/commit/c0b2d9ddea4f5c56159f011ca70203aa3f3c91fe)), closes [nanobpm/nano-ide#314](https://github.com/nanobpm/nano-ide/issues/314) [355/#356](https://github.com/nanobpm/nano-workforce/issues/356) [nano-ide#405](https://github.com/nano-ide/issues/405)

## [0.106.3](https://github.com/nanobpm/nano-workforce/compare/v0.106.2...v0.106.3) (2026-08-20)


### Bug Fixes

* **models:** regenerate stale retro.bpmn DI ([#365](https://github.com/nanobpm/nano-workforce/issues/365)) ([5619ee5](https://github.com/nanobpm/nano-workforce/commit/5619ee5805fb788ae5deebeb75bb0aa11f9c478d)), closes [355/#356](https://github.com/nanobpm/nano-workforce/issues/356)

## [0.106.2](https://github.com/nanobpm/nano-workforce/compare/v0.106.1...v0.106.2) (2026-08-20)


### Bug Fixes

* **velocity:** bucket burn-up by local timezone, not UTC ([#361](https://github.com/nanobpm/nano-workforce/issues/361)) ([#362](https://github.com/nanobpm/nano-workforce/issues/362)) ([84d842a](https://github.com/nanobpm/nano-workforce/commit/84d842ad443fba8a0c399bdd5f4fca466da4a21c))

## [0.106.1](https://github.com/nanobpm/nano-workforce/compare/v0.106.0...v0.106.1) (2026-08-20)


### Bug Fixes

* **migrations:** gate migration immutability + add upgrade smoke test ([#357](https://github.com/nanobpm/nano-workforce/issues/357)) ([#359](https://github.com/nanobpm/nano-workforce/issues/359)) ([7f7c6a6](https://github.com/nanobpm/nano-workforce/commit/7f7c6a6c59dac33602441c729dca897b3b23fabc)), closes [#311](https://github.com/nanobpm/nano-workforce/issues/311) [#316](https://github.com/nanobpm/nano-workforce/issues/316) [#351](https://github.com/nanobpm/nano-workforce/issues/351) [#355](https://github.com/nanobpm/nano-workforce/issues/355)

# [0.106.0](https://github.com/nanobpm/nano-workforce/compare/v0.105.0...v0.106.0) (2026-08-20)


### Features

* escalate unmet/undisclosed conformance deviations to the Tasks inbox ([#356](https://github.com/nanobpm/nano-workforce/issues/356)) ([5ad24bc](https://github.com/nanobpm/nano-workforce/commit/5ad24bcadf833934804973a25fd96f4eb4d28a84)), closes [#354](https://github.com/nanobpm/nano-workforce/issues/354) [#354](https://github.com/nanobpm/nano-workforce/issues/354)

# [0.105.0](https://github.com/nanobpm/nano-workforce/compare/v0.104.0...v0.105.0) (2026-08-19)


### Features

* examine epic implementation against spec in retro (conformance) ([#355](https://github.com/nanobpm/nano-workforce/issues/355)) ([c52d059](https://github.com/nanobpm/nano-workforce/commit/c52d0594d767c551d31ed967d1ef79cb30e82ceb)), closes [#217](https://github.com/nanobpm/nano-workforce/issues/217) [#216](https://github.com/nanobpm/nano-workforce/issues/216) [#217](https://github.com/nanobpm/nano-workforce/issues/217)

# [0.104.0](https://github.com/nanobpm/nano-workforce/compare/v0.103.0...v0.104.0) (2026-08-19)


### Features

* **durable-resume:** enrolment gate + re-lease world-restore wiring ([#325](https://github.com/nanobpm/nano-workforce/issues/325)) ([#351](https://github.com/nanobpm/nano-workforce/issues/351)) ([b495dfa](https://github.com/nanobpm/nano-workforce/commit/b495dfabfda3e9e0953c6637342b79ca0c8148cc))

# [0.103.0](https://github.com/nanobpm/nano-workforce/compare/v0.102.1...v0.103.0) (2026-08-19)


### Features

* **feature:** intake-time readiness gate for single-issue runs ([#295](https://github.com/nanobpm/nano-workforce/issues/295)) ([#349](https://github.com/nanobpm/nano-workforce/issues/349)) ([09b519b](https://github.com/nanobpm/nano-workforce/commit/09b519be9ff21c8821b3ec3e0687541710be718b)), closes [owner/repo#N](https://github.com/owner/repo/issues/N)

## [0.102.1](https://github.com/nanobpm/nano-workforce/compare/v0.102.0...v0.102.1) (2026-08-19)


### Bug Fixes

* **merge-loop:** re-attempt merge for stale/transient CI instead of paging a human ([#348](https://github.com/nanobpm/nano-workforce/issues/348)) ([#350](https://github.com/nanobpm/nano-workforce/issues/350)) ([87ce2d6](https://github.com/nanobpm/nano-workforce/commit/87ce2d69e893b4b0f965f481d6c247fb8fcb84e8))

# [0.102.0](https://github.com/nanobpm/nano-workforce/compare/v0.101.1...v0.102.0) (2026-08-19)


### Features

* **console:** merged-per-day burn-down/throughput chart ([#345](https://github.com/nanobpm/nano-workforce/issues/345)) ([d4b27a9](https://github.com/nanobpm/nano-workforce/commit/d4b27a9cad36217db7c8ffc49ef26e0f31fb688e)), closes [#344](https://github.com/nanobpm/nano-workforce/issues/344) [#290](https://github.com/nanobpm/nano-workforce/issues/290) [#337](https://github.com/nanobpm/nano-workforce/issues/337) [#339](https://github.com/nanobpm/nano-workforce/issues/339) [#340](https://github.com/nanobpm/nano-workforce/issues/340) [#338](https://github.com/nanobpm/nano-workforce/issues/338)

## [0.101.1](https://github.com/nanobpm/nano-workforce/compare/v0.101.0...v0.101.1) (2026-08-19)


### Bug Fixes

* **merge-loop:** abandon a closed-not-merged PR instead of escalating ([#342](https://github.com/nanobpm/nano-workforce/issues/342)) ([#343](https://github.com/nanobpm/nano-workforce/issues/343)) ([10ea6be](https://github.com/nanobpm/nano-workforce/commit/10ea6be0e23c9315dfb71a6c94958826a1795a8c)), closes [#350](https://github.com/nanobpm/nano-workforce/issues/350)

# [0.101.0](https://github.com/nanobpm/nano-workforce/compare/v0.100.0...v0.101.0) (2026-08-19)


### Features

* **world:** durable world-restore — c8ctl working-tree reconstruction + effect fence ([#324](https://github.com/nanobpm/nano-workforce/issues/324)) ([#337](https://github.com/nanobpm/nano-workforce/issues/337)) ([d2f7655](https://github.com/nanobpm/nano-workforce/commit/d2f76557027eddeed062208ebaeb8136f7b9b922)), closes [#nextSeqOn](https://github.com/nanobpm/nano-workforce/issues/nextSeqOn) [#nextSeqOn](https://github.com/nanobpm/nano-workforce/issues/nextSeqOn) [#nextSeqOn](https://github.com/nanobpm/nano-workforce/issues/nextSeqOn) [#appendEffect](https://github.com/nanobpm/nano-workforce/issues/appendEffect) [#isFenceCollision](https://github.com/nanobpm/nano-workforce/issues/isFenceCollision) [#appendEffect](https://github.com/nanobpm/nano-workforce/issues/appendEffect) [#reconcileApplied](https://github.com/nanobpm/nano-workforce/issues/reconcileApplied) [#nextSeqOn](https://github.com/nanobpm/nano-workforce/issues/nextSeqOn)

# [0.100.0](https://github.com/nanobpm/nano-workforce/compare/v0.99.1...v0.100.0) (2026-08-19)


### Features

* retire interim feature-run escalation/blocked surface ([#339](https://github.com/nanobpm/nano-workforce/issues/339)) ([525d0f7](https://github.com/nanobpm/nano-workforce/commit/525d0f7a7f9661f640899e4bdf1b32052cff4ed9)), closes [#305](https://github.com/nanobpm/nano-workforce/issues/305) [#310](https://github.com/nanobpm/nano-workforce/issues/310) [#332](https://github.com/nanobpm/nano-workforce/issues/332) [#332](https://github.com/nanobpm/nano-workforce/issues/332)

## [0.99.1](https://github.com/nanobpm/nano-workforce/compare/v0.99.0...v0.99.1) (2026-08-19)


### Bug Fixes

* **convergence-loop:** route every escalation arm through gw-escalated ([#333](https://github.com/nanobpm/nano-workforce/issues/333)) ([#340](https://github.com/nanobpm/nano-workforce/issues/340)) ([0ad7a5c](https://github.com/nanobpm/nano-workforce/commit/0ad7a5c08a659a0ca26dc48def8c024d21a3a53a)), closes [#329](https://github.com/nanobpm/nano-workforce/issues/329)

# [0.99.0](https://github.com/nanobpm/nano-workforce/compare/v0.98.1...v0.99.0) (2026-08-19)


### Features

* **review-loop:** re-express the review-ready wait on the ReadinessProbe gate ([#259](https://github.com/nanobpm/nano-workforce/issues/259)) ([#338](https://github.com/nanobpm/nano-workforce/issues/338)) ([4d86509](https://github.com/nanobpm/nano-workforce/commit/4d86509f1f55dd9b31417add323e04da5b574b3d)), closes [#258](https://github.com/nanobpm/nano-workforce/issues/258) [#258](https://github.com/nanobpm/nano-workforce/issues/258)

## [0.98.1](https://github.com/nanobpm/nano-workforce/compare/v0.98.0...v0.98.1) (2026-08-19)


### Bug Fixes

* **merge-loop:** transient 'Base branch was modified' merge race → bounded retry, not escalate ([#335](https://github.com/nanobpm/nano-workforce/issues/335)) ([4093d50](https://github.com/nanobpm/nano-workforce/commit/4093d50b0ecd1a226bcfe7a5ecca10ba1db0937a)), closes [#330](https://github.com/nanobpm/nano-workforce/issues/330) [#334](https://github.com/nanobpm/nano-workforce/issues/334)

# [0.98.0](https://github.com/nanobpm/nano-workforce/compare/v0.97.1...v0.98.0) (2026-08-19)


### Features

* host-orchestrated per-task capability barrier for epic dispatch ([#289](https://github.com/nanobpm/nano-workforce/issues/289)) ([#290](https://github.com/nanobpm/nano-workforce/issues/290)) ([bb2f4bf](https://github.com/nanobpm/nano-workforce/commit/bb2f4bffb04b63d3b43bdec762d37770d03b1efb)), closes [263/#274](https://github.com/nanobpm/nano-workforce/issues/274)

## [0.97.1](https://github.com/nanobpm/nano-workforce/compare/v0.97.0...v0.97.1) (2026-08-19)


### Bug Fixes

* **merge-loop:** give merge-blocked escalation a question + gw-escalated guard ([#329](https://github.com/nanobpm/nano-workforce/issues/329)) ([#331](https://github.com/nanobpm/nano-workforce/issues/331)) ([abb2952](https://github.com/nanobpm/nano-workforce/commit/abb2952b5ff5874ff928085167f4a0fd5f0580e5))

# [0.97.0](https://github.com/nanobpm/nano-workforce/compare/v0.96.1...v0.97.0) (2026-08-19)


### Features

* **nav:** live open-tasks count badge on the Tasks nav item ([#306](https://github.com/nanobpm/nano-workforce/issues/306)) ([#330](https://github.com/nanobpm/nano-workforce/issues/330)) ([10aa55a](https://github.com/nanobpm/nano-workforce/commit/10aa55af9a3d5c60f13391f9e17361b6b33ac653)), closes [nano-ide#338](https://github.com/nano-ide/issues/338) [nano-ide#342](https://github.com/nano-ide/issues/342)

## [0.96.1](https://github.com/nanobpm/nano-workforce/compare/v0.96.0...v0.96.1) (2026-08-19)


### Bug Fixes

* **pages:** redesign the Epics table to a lean 6-column list ([#327](https://github.com/nanobpm/nano-workforce/issues/327)) ([#328](https://github.com/nanobpm/nano-workforce/issues/328)) ([b5842b3](https://github.com/nanobpm/nano-workforce/commit/b5842b33c89abb2db0aa6161fdddf32293452771)), closes [#87](https://github.com/nanobpm/nano-workforce/issues/87)

# [0.96.0](https://github.com/nanobpm/nano-workforce/compare/v0.95.0...v0.96.0) (2026-08-19)


### Features

* **escalations:** consolidate on native user_tasks — expand half (issue [#305](https://github.com/nanobpm/nano-workforce/issues/305)) ([#310](https://github.com/nanobpm/nano-workforce/issues/310)) ([fc5f4d4](https://github.com/nanobpm/nano-workforce/commit/fc5f4d4680223d0c7ca4572a7f883ce4257a26a5)), closes [nano-ide#333](https://github.com/nano-ide/issues/333)

# [0.95.0](https://github.com/nanobpm/nano-workforce/compare/v0.94.0...v0.95.0) (2026-08-19)


### Features

* **pages:** render "Updated" columns in the viewer's local time ([#302](https://github.com/nanobpm/nano-workforce/issues/302)) ([a73504d](https://github.com/nanobpm/nano-workforce/commit/a73504d6d6ebc968f21fa0f49eebf72774aa4b51)), closes [nano-ide#327](https://github.com/nano-ide/issues/327) [nano-ide#329](https://github.com/nano-ide/issues/329) [#301](https://github.com/nanobpm/nano-workforce/issues/301) [nano-ide#329](https://github.com/nano-ide/issues/329)

# [0.94.0](https://github.com/nanobpm/nano-workforce/compare/v0.93.0...v0.94.0) (2026-08-19)


### Features

* **pages:** feature-runs current stage links to the process instance ([#316](https://github.com/nanobpm/nano-workforce/issues/316)) ([4984f13](https://github.com/nanobpm/nano-workforce/commit/4984f13c1a3bd101499763731843ee4807bec49e)), closes [#315](https://github.com/nanobpm/nano-workforce/issues/315) [nano-ide#347](https://github.com/nano-ide/issues/347) [nanobpm/nano-ide#348](https://github.com/nanobpm/nano-ide/issues/348) [#311](https://github.com/nanobpm/nano-workforce/issues/311) [#307](https://github.com/nanobpm/nano-workforce/issues/307)

# [0.93.0](https://github.com/nanobpm/nano-workforce/compare/v0.92.0...v0.93.0) (2026-08-19)


### Features

* enforce scope-integrity guards in the review-convergence loop ([#314](https://github.com/nanobpm/nano-workforce/issues/314)) ([0a2a012](https://github.com/nanobpm/nano-workforce/commit/0a2a012b5d11e129de27633f1ef8508bc0fb457b)), closes [#631](https://github.com/nanobpm/nano-workforce/issues/631) [#863](https://github.com/nanobpm/nano-workforce/issues/863) [#872](https://github.com/nanobpm/nano-workforce/issues/872) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [#313](https://github.com/nanobpm/nano-workforce/issues/313) [#N](https://github.com/nanobpm/nano-workforce/issues/N) [owner/repo#N](https://github.com/owner/repo/issues/N)

# [0.92.0](https://github.com/nanobpm/nano-workforce/compare/v0.91.0...v0.92.0) (2026-08-19)


### Bug Fixes

* **e2e:** polyfill EngineClient.openUserTasks in the testkit shim ([#309](https://github.com/nanobpm/nano-workforce/issues/309)) ([#312](https://github.com/nanobpm/nano-workforce/issues/312)) ([22609d5](https://github.com/nanobpm/nano-workforce/commit/22609d57789d09a1062cf8388b37a76ef293d4f0)), closes [#297](https://github.com/nanobpm/nano-workforce/issues/297) [#294](https://github.com/nanobpm/nano-workforce/issues/294)


### Features

* **epics:** bucket epics on delivery, not raw status, with a dismiss affordance ([#303](https://github.com/nanobpm/nano-workforce/issues/303)) ([4f9bd1a](https://github.com/nanobpm/nano-workforce/commit/4f9bd1a6d2853ffeacbdd6b744d9dd4efffba0ea)), closes [#298](https://github.com/nanobpm/nano-workforce/issues/298) [#298](https://github.com/nanobpm/nano-workforce/issues/298)

# [0.91.0](https://github.com/nanobpm/nano-workforce/compare/v0.90.0...v0.91.0) (2026-08-19)


### Features

* **tasks:** show subject title with repo/issue# as subtitle ([#308](https://github.com/nanobpm/nano-workforce/issues/308)) ([#311](https://github.com/nanobpm/nano-workforce/issues/311)) ([5771b38](https://github.com/nanobpm/nano-workforce/commit/5771b38abc33f4f88329d69c808214dfd42f5113))

# [0.90.0](https://github.com/nanobpm/nano-workforce/compare/v0.89.0...v0.90.0) (2026-08-19)


### Features

* **convergence:** surface epic / cross-slice lineage on the PR-row detail ([#307](https://github.com/nanobpm/nano-workforce/issues/307)) ([7010b88](https://github.com/nanobpm/nano-workforce/commit/7010b88889529aec173c552bab2a1e7b881ba9da)), closes [nanobpm/nano-workforce#304](https://github.com/nanobpm/nano-workforce/issues/304)

# [0.89.0](https://github.com/nanobpm/nano-workforce/compare/v0.88.1...v0.89.0) (2026-08-19)


### Features

* auto-open the epic integration-branch → default-branch promotion PR on landing ([#299](https://github.com/nanobpm/nano-workforce/issues/299)) ([#300](https://github.com/nanobpm/nano-workforce/issues/300)) ([24a8854](https://github.com/nanobpm/nano-workforce/commit/24a885484ae69bd654edd4d05fa198561e2db5dd))

## [0.88.1](https://github.com/nanobpm/nano-workforce/compare/v0.88.0...v0.88.1) (2026-08-18)


### Bug Fixes

* scope user-task pollers to open tasks so they can't latch a COMPLETED task ([#297](https://github.com/nanobpm/nano-workforce/issues/297)) ([131a796](https://github.com/nanobpm/nano-workforce/commit/131a796dfaed8f9b2eb25526f6583b86b8d7b0df)), closes [#294](https://github.com/nanobpm/nano-workforce/issues/294)

# [0.88.0](https://github.com/nanobpm/nano-workforce/compare/v0.87.0...v0.88.0) (2026-08-18)


### Features

* **service:** branch-scoped treeless clone for review-job repo envelope ([#287](https://github.com/nanobpm/nano-workforce/issues/287)) ([#288](https://github.com/nanobpm/nano-workforce/issues/288)) ([c90dc23](https://github.com/nanobpm/nano-workforce/commit/c90dc23274fbb5e19835e25eef755f88337ab86f)), closes [jwulf/c8ctl-plugin-nano#91](https://github.com/jwulf/c8ctl-plugin-nano/issues/91)

# [0.87.0](https://github.com/nanobpm/nano-workforce/compare/v0.86.0...v0.87.0) (2026-08-18)


### Features

* **agentic:** frictionless zero-config cockpit — LOCAL mode accepts a tokenless upgrade ([#283](https://github.com/nanobpm/nano-workforce/issues/283)) ([b23dfbb](https://github.com/nanobpm/nano-workforce/commit/b23dfbb018241e4719c6ea664f6428d094069aa6)), closes [#278](https://github.com/nanobpm/nano-workforce/issues/278) [#224](https://github.com/nanobpm/nano-workforce/issues/224) [#282](https://github.com/nanobpm/nano-workforce/issues/282)

# [0.86.0](https://github.com/nanobpm/nano-workforce/compare/v0.85.3...v0.86.0) (2026-08-18)


### Features

* **agentic:** enrolment hub — crew vocab, capability→SERVE & demand×supply board ([#152](https://github.com/nanobpm/nano-workforce/issues/152)) ([#281](https://github.com/nanobpm/nano-workforce/issues/281)) ([baf74e7](https://github.com/nanobpm/nano-workforce/commit/baf74e736a53af55883a78dcf1f84cc1d6c140c7)), closes [#145](https://github.com/nanobpm/nano-workforce/issues/145) [red/#blue](https://github.com/nanobpm/nano-workforce/issues/blue) [#153](https://github.com/nanobpm/nano-workforce/issues/153) [#red](https://github.com/nanobpm/nano-workforce/issues/red) [#blue](https://github.com/nanobpm/nano-workforce/issues/blue) [#145](https://github.com/nanobpm/nano-workforce/issues/145) [#153](https://github.com/nanobpm/nano-workforce/issues/153) [#board-root](https://github.com/nanobpm/nano-workforce/issues/board-root)

## [0.85.3](https://github.com/nanobpm/nano-workforce/compare/v0.85.2...v0.85.3) (2026-08-18)


### Bug Fixes

* resolve cockpit endpoints base-relative so Studio App-View populates ([#280](https://github.com/nanobpm/nano-workforce/issues/280)) ([eb7b69b](https://github.com/nanobpm/nano-workforce/commit/eb7b69bf5e3df192205e5ac227e36a01ceb71a2b)), closes [#279](https://github.com/nanobpm/nano-workforce/issues/279)

## [0.85.2](https://github.com/nanobpm/nano-workforce/compare/v0.85.1...v0.85.2) (2026-08-18)


### Bug Fixes

* **agentic:** open LOCAL channel on trusted LAN, drop unverified capability credential ([#278](https://github.com/nanobpm/nano-workforce/issues/278)) ([dc1e37a](https://github.com/nanobpm/nano-workforce/commit/dc1e37a8771beeb18e7e66b36bcfaffa498ed509))

## [0.85.1](https://github.com/nanobpm/nano-workforce/compare/v0.85.0...v0.85.1) (2026-08-18)


### Bug Fixes

* **deps:** bump @nanobpm/urban to ^0.55.0 ([#276](https://github.com/nanobpm/nano-workforce/issues/276)) ([08fe794](https://github.com/nanobpm/nano-workforce/commit/08fe794280c32e5a63cc4fd5a166dd4e35c1b8e8)), closes [276/#277](https://github.com/nanobpm/nano-workforce/issues/277)

# [0.85.0](https://github.com/nanobpm/nano-workforce/compare/v0.84.0...v0.85.0) (2026-08-17)


### Features

* **readiness:** capability probe kind — resolve capability→version from publish provenance, late-bind + pin ([#274](https://github.com/nanobpm/nano-workforce/issues/274)) ([#275](https://github.com/nanobpm/nano-workforce/issues/275)) ([33171b7](https://github.com/nanobpm/nano-workforce/commit/33171b73a69d5b130f205be12e7f0988b3f268a6)), closes [#258](https://github.com/nanobpm/nano-workforce/issues/258)

# [0.84.0](https://github.com/nanobpm/nano-workforce/compare/v0.83.0...v0.84.0) (2026-08-17)


### Features

* **ui:** render narrative epic-detail sections with urban prose renderer ([#270](https://github.com/nanobpm/nano-workforce/issues/270)) ([#271](https://github.com/nanobpm/nano-workforce/issues/271)) ([38c67a4](https://github.com/nanobpm/nano-workforce/commit/38c67a479693730b9a79f3a7b0f88ef574d3a456)), closes [nano-ide#274](https://github.com/nano-ide/issues/274) [#87](https://github.com/nanobpm/nano-workforce/issues/87) [274/#275](https://github.com/nanobpm/nano-workforce/issues/275)

# [0.83.0](https://github.com/nanobpm/nano-workforce/compare/v0.82.1...v0.83.0) (2026-08-17)


### Features

* **feature-view:** release intent-first pipeline view with stage chips ([0342edb](https://github.com/nanobpm/nano-workforce/commit/0342edbf67372450d6c499c1d39dc042e8dda342)), closes [#267](https://github.com/nanobpm/nano-workforce/issues/267) [#266](https://github.com/nanobpm/nano-workforce/issues/266)

## [0.82.1](https://github.com/nanobpm/nano-workforce/compare/v0.82.0...v0.82.1) (2026-08-17)


### Bug Fixes

* **plan-fanout:** make the wave-merge barrier level-triggered ([#262](https://github.com/nanobpm/nano-workforce/issues/262)) ([#264](https://github.com/nanobpm/nano-workforce/issues/264)) ([ae939d8](https://github.com/nanobpm/nano-workforce/commit/ae939d8e96f136f820fcae9149c120806ddc6f1b))

# [0.82.0](https://github.com/nanobpm/nano-workforce/compare/v0.81.0...v0.82.0) (2026-08-17)


### Features

* reify epic domain lifecycle as derived plans.epic_phase ([#261](https://github.com/nanobpm/nano-workforce/issues/261)) ([#265](https://github.com/nanobpm/nano-workforce/issues/265)) ([4cc9dee](https://github.com/nanobpm/nano-workforce/commit/4cc9deee86b800206d264d96269e6a98e8753883)), closes [#266](https://github.com/nanobpm/nano-workforce/issues/266) [nwf#245](https://github.com/nwf/issues/245) [nano-ide#254](https://github.com/nano-ide/issues/254)

# [0.81.0](https://github.com/nanobpm/nano-workforce/compare/v0.80.0...v0.81.0) (2026-08-17)


### Features

* durable artifact-readiness wait-gate primitive (ADR 0001 §2) ([#260](https://github.com/nanobpm/nano-workforce/issues/260)) ([e787488](https://github.com/nanobpm/nano-workforce/commit/e787488c074b9e4e44946a4144b814b34caffe57)), closes [#258](https://github.com/nanobpm/nano-workforce/issues/258) [#259](https://github.com/nanobpm/nano-workforce/issues/259) [#258](https://github.com/nanobpm/nano-workforce/issues/258)

# [0.80.0](https://github.com/nanobpm/nano-workforce/compare/v0.79.0...v0.80.0) (2026-08-17)


### Features

* thread request→PR lineage and project intent→progress ([#245](https://github.com/nanobpm/nano-workforce/issues/245)) ([#253](https://github.com/nanobpm/nano-workforce/issues/253)) ([b603276](https://github.com/nanobpm/nano-workforce/commit/b603276ce65500b351293497e9af7a3e899d73e5))

# [0.79.0](https://github.com/nanobpm/nano-workforce/compare/v0.78.0...v0.79.0) (2026-08-17)


### Features

* **agentic:** event-sourced transcripts — typed vocabulary + derive fold + replay-by-fork ([#251](https://github.com/nanobpm/nano-workforce/issues/251)) ([#252](https://github.com/nanobpm/nano-workforce/issues/252)) ([afa7190](https://github.com/nanobpm/nano-workforce/commit/afa7190db2c19e088ae3fb058a2b43d72f54a8df)), closes [146/#222](https://github.com/nanobpm/nano-workforce/issues/222)

# [0.78.0](https://github.com/nanobpm/nano-workforce/compare/v0.77.0...v0.78.0) (2026-08-17)


### Features

* converge the merge-loop escalation onto one native user-task pathway ([#256](https://github.com/nanobpm/nano-workforce/issues/256)) ([#257](https://github.com/nanobpm/nano-workforce/issues/257)) ([16551ee](https://github.com/nanobpm/nano-workforce/commit/16551ee59015081dcf20294ffdd05a078564b775))

# [0.77.0](https://github.com/nanobpm/nano-workforce/compare/v0.76.0...v0.77.0) (2026-08-17)


### Features

* bind the app to all interfaces so a remote worker fleet can reach it ([#224](https://github.com/nanobpm/nano-workforce/issues/224)) ([#255](https://github.com/nanobpm/nano-workforce/issues/255)) ([5968717](https://github.com/nanobpm/nano-workforce/commit/5968717416e13ff739b797822eb0d44ff51cc9cb)), closes [12778/#828](https://github.com/nanobpm/nano-workforce/issues/828) [12801/#252](https://github.com/nanobpm/nano-workforce/issues/252) [#228](https://github.com/nanobpm/nano-workforce/issues/228)

# [0.76.0](https://github.com/nanobpm/nano-workforce/compare/v0.75.0...v0.76.0) (2026-08-17)


### Features

* **ui:** adopt urban 0.52.0 dataGrid subtitle/width/truncate on identity grids ([#250](https://github.com/nanobpm/nano-workforce/issues/250)) ([abcae46](https://github.com/nanobpm/nano-workforce/commit/abcae4678e9b2a481372df3a42bc0ddedaa671b3)), closes [#260](https://github.com/nanobpm/nano-workforce/issues/260) [#259](https://github.com/nanobpm/nano-workforce/issues/259) [owner/repo#N](https://github.com/owner/repo/issues/N) [#248](https://github.com/nanobpm/nano-workforce/issues/248) [#249](https://github.com/nanobpm/nano-workforce/issues/249) [#259](https://github.com/nanobpm/nano-workforce/issues/259)

# [0.75.0](https://github.com/nanobpm/nano-workforce/compare/v0.74.0...v0.75.0) (2026-08-17)


### Features

* surface issue/PR titles on dispatch surfaces ([#248](https://github.com/nanobpm/nano-workforce/issues/248)) ([#249](https://github.com/nanobpm/nano-workforce/issues/249)) ([a63f6dd](https://github.com/nanobpm/nano-workforce/commit/a63f6dd9bab3040cdc61c807bdc999ce9a591299))

# [0.74.0](https://github.com/nanobpm/nano-workforce/compare/v0.73.1...v0.74.0) (2026-08-16)


### Features

* **feature:** thread optional custom instructions to the implementation agent ([#247](https://github.com/nanobpm/nano-workforce/issues/247)) ([8b65495](https://github.com/nanobpm/nano-workforce/commit/8b65495a739b01560937fa108ed4def16c3ffd85))

## [0.73.1](https://github.com/nanobpm/nano-workforce/compare/v0.73.0...v0.73.1) (2026-08-16)


### Bug Fixes

* **merge:** treat a Depends-on ref that is not a PR as non-blocking ([#246](https://github.com/nanobpm/nano-workforce/issues/246)) ([c800f81](https://github.com/nanobpm/nano-workforce/commit/c800f81b02b3a9a787d79552f4e5eef9971e3edf)), closes [Magikcraft/nano-bpm#806](https://github.com/Magikcraft/nano-bpm/issues/806)

# [0.73.0](https://github.com/nanobpm/nano-workforce/compare/v0.72.1...v0.73.0) (2026-08-15)


### Features

* **deploy:** resources/ deploy-by-convention; drop models; docs→docs/ (ADR 0062 step 3) ([#241](https://github.com/nanobpm/nano-workforce/issues/241)) ([9f7f85c](https://github.com/nanobpm/nano-workforce/commit/9f7f85c1231ce228c4468ac8f5222dd14d84022b)), closes [nanobpm/nano-ide#244](https://github.com/nanobpm/nano-ide/issues/244) [#244](https://github.com/nanobpm/nano-workforce/issues/244) [#239](https://github.com/nanobpm/nano-workforce/issues/239) [nanobpm/nano-ide#244](https://github.com/nanobpm/nano-ide/issues/244) [nanobpm/nano-workforce#239](https://github.com/nanobpm/nano-workforce/issues/239)

## [0.72.1](https://github.com/nanobpm/nano-workforce/compare/v0.72.0...v0.72.1) (2026-08-15)


### Bug Fixes

* remove question from table ([#240](https://github.com/nanobpm/nano-workforce/issues/240)) ([d672206](https://github.com/nanobpm/nano-workforce/commit/d6722063c3110672f8e2f0ee8c955c7ab0b39577))

# [0.72.0](https://github.com/nanobpm/nano-workforce/compare/v0.71.0...v0.72.0) (2026-08-15)


### Features

* coordinate shared contracts via a durable registry + blackboard signal + reconciliation pass ([#229](https://github.com/nanobpm/nano-workforce/issues/229)) ([2c250b5](https://github.com/nanobpm/nano-workforce/commit/2c250b51596e1a062c4e09c6aef638010abea793)), closes [#223](https://github.com/nanobpm/nano-workforce/issues/223) [#234](https://github.com/nanobpm/nano-workforce/issues/234) [214/#217](https://github.com/nanobpm/nano-workforce/issues/217) [#223](https://github.com/nanobpm/nano-workforce/issues/223) [#227](https://github.com/nanobpm/nano-workforce/issues/227) [#227](https://github.com/nanobpm/nano-workforce/issues/227)

# [0.71.0](https://github.com/nanobpm/nano-workforce/compare/v0.70.2...v0.71.0) (2026-08-15)


### Features

* add a Tasks page to resolve native user-task escalations in the UI ([#238](https://github.com/nanobpm/nano-workforce/issues/238)) ([4dcd1a1](https://github.com/nanobpm/nano-workforce/commit/4dcd1a1ca1756bec45997ce619ed92bff31d03d6)), closes [210/#220](https://github.com/nanobpm/nano-workforce/issues/220)

## [0.70.2](https://github.com/nanobpm/nano-workforce/compare/v0.70.1...v0.70.2) (2026-08-15)


### Bug Fixes

* **merge-loop:** add agent-task liveness SLA backstop for rebase/fix-ci ([#237](https://github.com/nanobpm/nano-workforce/issues/237)) ([c77cdca](https://github.com/nanobpm/nano-workforce/commit/c77cdca974a1e53ef2f9757cc5cedf95068713f1))

## [0.70.1](https://github.com/nanobpm/nano-workforce/compare/v0.70.0...v0.70.1) (2026-08-15)


### Bug Fixes

* **convergence:** don't re-review a no-progress round ([#230](https://github.com/nanobpm/nano-workforce/issues/230)) ([a8ea844](https://github.com/nanobpm/nano-workforce/commit/a8ea84444b351989f716124d0b485b42e1ec2a35)), closes [#231](https://github.com/nanobpm/nano-workforce/issues/231) [Magikcraft/nano-bpm#770](https://github.com/Magikcraft/nano-bpm/issues/770) [#770](https://github.com/nanobpm/nano-workforce/issues/770) [nanobpm/nano-workforce#225](https://github.com/nanobpm/nano-workforce/issues/225) [#2](https://github.com/nanobpm/nano-workforce/issues/2) [#770](https://github.com/nanobpm/nano-workforce/issues/770)

# [0.70.0](https://github.com/nanobpm/nano-workforce/compare/v0.69.1...v0.70.0) (2026-08-15)


### Features

* **agentic:** transcript read path + cockpit past-session replay ([#222](https://github.com/nanobpm/nano-workforce/issues/222)) ([#225](https://github.com/nanobpm/nano-workforce/issues/225)) ([a93cdd0](https://github.com/nanobpm/nano-workforce/commit/a93cdd0824a3afcb44feffdb2dafc7732154545e)), closes [#refreshPast](https://github.com/nanobpm/nano-workforce/issues/refreshPast) [mode/#shownStream](https://github.com/nanobpm/nano-workforce/issues/shownStream) [#refreshPast](https://github.com/nanobpm/nano-workforce/issues/refreshPast)

## [0.69.1](https://github.com/nanobpm/nano-workforce/compare/v0.69.0...v0.69.1) (2026-08-15)


### Bug Fixes

* **models:** add required resourceType to all linkedResources ([#234](https://github.com/nanobpm/nano-workforce/issues/234)) ([#235](https://github.com/nanobpm/nano-workforce/issues/235)) ([a3ac02f](https://github.com/nanobpm/nano-workforce/commit/a3ac02f308c813a778682ace21718f4f7e446c52)), closes [Magikcraft/nano-bpm#768](https://github.com/Magikcraft/nano-bpm/issues/768) [#768](https://github.com/nanobpm/nano-workforce/issues/768)

# [0.69.0](https://github.com/nanobpm/nano-workforce/compare/v0.68.0...v0.69.0) (2026-08-15)


### Features

* **agentic:** enable nwf for a remote fleet — loopback-guard the LOCAL token + document network posture ([#224](https://github.com/nanobpm/nano-workforce/issues/224)) ([#228](https://github.com/nanobpm/nano-workforce/issues/228)) ([73f6170](https://github.com/nanobpm/nano-workforce/commit/73f6170ff4c0df0ad6c4eb2a2e6e9b3df5d1e343)), closes [nano-ide#235](https://github.com/nano-ide/issues/235) [nano-ide#235](https://github.com/nano-ide/issues/235)

# [0.68.0](https://github.com/nanobpm/nano-workforce/compare/v0.67.0...v0.68.0) (2026-08-14)


### Features

* **feature:** UI completion affordance for blocked feature runs ([#220](https://github.com/nanobpm/nano-workforce/issues/220)) ([#221](https://github.com/nanobpm/nano-workforce/issues/221)) ([5b68ad4](https://github.com/nanobpm/nano-workforce/commit/5b68ad4871e21d59224d69cde0b95f02247884ae)), closes [#210](https://github.com/nanobpm/nano-workforce/issues/210)

# [0.67.0](https://github.com/nanobpm/nano-workforce/compare/v0.66.0...v0.67.0) (2026-08-14)


### Features

* **agentic:** local-first visibility — on by default, security opt-in (hub) ([#218](https://github.com/nanobpm/nano-workforce/issues/218)) ([ffef1d9](https://github.com/nanobpm/nano-workforce/commit/ffef1d9819679cb6995ad2d2825bce5c6cabccb5)), closes [jwulf/c8ctl-plugin-nano#38](https://github.com/jwulf/c8ctl-plugin-nano/issues/38)

# [0.66.0](https://github.com/nanobpm/nano-workforce/compare/v0.65.0...v0.66.0) (2026-08-14)


### Features

* derive record-plan/record-wave/record-trial-merge array inputs from the model ([#212](https://github.com/nanobpm/nano-workforce/issues/212)) ([95f1694](https://github.com/nanobpm/nano-workforce/commit/95f16944918b99107e784eed5ab69a5962365ec4)), closes [#211](https://github.com/nanobpm/nano-workforce/issues/211) [#211](https://github.com/nanobpm/nano-workforce/issues/211) [#211](https://github.com/nanobpm/nano-workforce/issues/211) [#211](https://github.com/nanobpm/nano-workforce/issues/211)

# [0.65.0](https://github.com/nanobpm/nano-workforce/compare/v0.64.0...v0.65.0) (2026-08-13)


### Features

* surface native feature-run escalations in the nwf UI ([#213](https://github.com/nanobpm/nano-workforce/issues/213)) ([cf14724](https://github.com/nanobpm/nano-workforce/commit/cf1472419e2c68be4902a1fce2dabfcf39f2ae54)), closes [#210](https://github.com/nanobpm/nano-workforce/issues/210) [#210](https://github.com/nanobpm/nano-workforce/issues/210)

# [0.64.0](https://github.com/nanobpm/nano-workforce/compare/v0.63.0...v0.64.0) (2026-08-13)


### Features

* type workers off the generated data envelope ([#201](https://github.com/nanobpm/nano-workforce/issues/201)) ([#208](https://github.com/nanobpm/nano-workforce/issues/208)) ([792083f](https://github.com/nanobpm/nano-workforce/commit/792083f153050862a11224288b0e27e769ab06ba)), closes [nano-ide#225](https://github.com/nano-ide/issues/225) [#225](https://github.com/nanobpm/nano-workforce/issues/225) [#228](https://github.com/nanobpm/nano-workforce/issues/228) [#211](https://github.com/nanobpm/nano-workforce/issues/211) [#211](https://github.com/nanobpm/nano-workforce/issues/211)

# [0.63.0](https://github.com/nanobpm/nano-workforce/compare/v0.62.0...v0.63.0) (2026-08-13)


### Features

* Overview landing page with collapsible active-work sections ([#206](https://github.com/nanobpm/nano-workforce/issues/206)) ([64c91df](https://github.com/nanobpm/nano-workforce/commit/64c91dfacd6b9b660a7bbbb1a3c9a8a78603b247)), closes [nanobpm/nano-ide#227](https://github.com/nanobpm/nano-ide/issues/227) [#205](https://github.com/nanobpm/nano-workforce/issues/205)

# [0.62.0](https://github.com/nanobpm/nano-workforce/compare/v0.61.1...v0.62.0) (2026-08-13)


### Features

* **feature-prompt:** claim the issue with a comment before starting work ([#207](https://github.com/nanobpm/nano-workforce/issues/207)) ([b1b23c9](https://github.com/nanobpm/nano-workforce/commit/b1b23c9928704616aa2173cfa056668a11d32e1c))

## [0.61.1](https://github.com/nanobpm/nano-workforce/compare/v0.61.0...v0.61.1) (2026-08-13)


### Bug Fixes

* **feature:** reconcile Feature-history status + escalate blocked runs ([#204](https://github.com/nanobpm/nano-workforce/issues/204)) ([5ef9461](https://github.com/nanobpm/nano-workforce/commit/5ef94613f09b557806eb9254545df1984025077c)), closes [#171](https://github.com/nanobpm/nano-workforce/issues/171)

# [0.61.0](https://github.com/nanobpm/nano-workforce/compare/v0.60.0...v0.61.0) (2026-08-13)


### Features

* prompts as linked resources (bindingType: latest) — live mid-epic updates ([#198](https://github.com/nanobpm/nano-workforce/issues/198)) ([#203](https://github.com/nanobpm/nano-workforce/issues/203)) ([24a83e0](https://github.com/nanobpm/nano-workforce/commit/24a83e01f7e7b4f6e5296ce90c63fa44105aa058)), closes [#169](https://github.com/nanobpm/nano-workforce/issues/169) [#169](https://github.com/nanobpm/nano-workforce/issues/169)

# [0.60.0](https://github.com/nanobpm/nano-workforce/compare/v0.59.0...v0.60.0) (2026-08-13)


### Features

* **pages:** mark required form fields for inline validation hints ([#199](https://github.com/nanobpm/nano-workforce/issues/199)) ([15f0038](https://github.com/nanobpm/nano-workforce/commit/15f003809d0ec3294415161a79d73ef53c2703f2)), closes [nano-ide#223](https://github.com/nano-ide/issues/223) [nano-ide#223](https://github.com/nano-ide/issues/223)

# [0.59.0](https://github.com/nanobpm/nano-workforce/compare/v0.58.1...v0.59.0) (2026-08-13)


### Features

* derive epic delivery signal (converging vs landed) ([#197](https://github.com/nanobpm/nano-workforce/issues/197)) ([39ab5f1](https://github.com/nanobpm/nano-workforce/commit/39ab5f1b2628aadd350e9043ab0114103a24a1e2)), closes [#171](https://github.com/nanobpm/nano-workforce/issues/171) [#171](https://github.com/nanobpm/nano-workforce/issues/171)

## [0.58.1](https://github.com/nanobpm/nano-workforce/compare/v0.58.0...v0.58.1) (2026-08-13)


### Bug Fixes

* regenerate nano-generated/ before start (prestart: urban gen) ([#195](https://github.com/nanobpm/nano-workforce/issues/195)) ([d45fe22](https://github.com/nanobpm/nano-workforce/commit/d45fe22de58766730721f51cbcb7e97d6f4f06c8)), closes [#192](https://github.com/nanobpm/nano-workforce/issues/192)

# [0.58.0](https://github.com/nanobpm/nano-workforce/compare/v0.57.0...v0.58.0) (2026-08-13)


### Features

* single-issue feature run — one issue → one PR (+ optional converge/merge) ([#194](https://github.com/nanobpm/nano-workforce/issues/194)) ([7557439](https://github.com/nanobpm/nano-workforce/commit/7557439e7f88383a5da62fda45994a37f6262007)), closes [post-#192](https://github.com/post-/issues/192) [#172](https://github.com/nanobpm/nano-workforce/issues/172) [#172](https://github.com/nanobpm/nano-workforce/issues/172) [owner/repo#N](https://github.com/owner/repo/issues/N)

# [0.57.0](https://github.com/nanobpm/nano-workforce/compare/v0.56.0...v0.57.0) (2026-08-13)


### Features

* **app-view:** show epic base branch in epics overview grid ([#159](https://github.com/nanobpm/nano-workforce/issues/159)) ([#164](https://github.com/nanobpm/nano-workforce/issues/164)) ([216cb0f](https://github.com/nanobpm/nano-workforce/commit/216cb0f515561fbaa646725593707ae6a2418246))

# [0.56.0](https://github.com/nanobpm/nano-workforce/compare/v0.55.0...v0.56.0) (2026-08-13)


### Features

* correlate jobKeys to process/plan across supply report + cockpit (H6) ([#182](https://github.com/nanobpm/nano-workforce/issues/182)) ([f6e2b0d](https://github.com/nanobpm/nano-workforce/commit/f6e2b0d5f804c4c30863e5f5c66bbdc835025046)), closes [#142](https://github.com/nanobpm/nano-workforce/issues/142) [#152](https://github.com/nanobpm/nano-workforce/issues/152) [#149](https://github.com/nanobpm/nano-workforce/issues/149)

# [0.55.0](https://github.com/nanobpm/nano-workforce/compare/v0.54.0...v0.55.0) (2026-08-13)


### Features

* supply-only agentic cockpit page + report endpoint (H5) ([#173](https://github.com/nanobpm/nano-workforce/issues/173)) ([428f7f3](https://github.com/nanobpm/nano-workforce/commit/428f7f3a8ca35ea05c8b9c0dbc478d24d125486a)), closes [#144](https://github.com/nanobpm/nano-workforce/issues/144) [#146](https://github.com/nanobpm/nano-workforce/issues/146) [#152](https://github.com/nanobpm/nano-workforce/issues/152) [#148](https://github.com/nanobpm/nano-workforce/issues/148) [#144](https://github.com/nanobpm/nano-workforce/issues/144) [#146](https://github.com/nanobpm/nano-workforce/issues/146)

# [0.54.0](https://github.com/nanobpm/nano-workforce/compare/v0.53.0...v0.54.0) (2026-08-13)


### Features

* generalize the advisory blackboard onto the agentic channel (H4) ([#166](https://github.com/nanobpm/nano-workforce/issues/166)) ([450a4fa](https://github.com/nanobpm/nano-workforce/commit/450a4fa4a75ad1cdc2a78eef6f95aa2f45bebb9f)), closes [#147](https://github.com/nanobpm/nano-workforce/issues/147) [#147](https://github.com/nanobpm/nano-workforce/issues/147) [#143](https://github.com/nanobpm/nano-workforce/issues/143)

# [0.53.0](https://github.com/nanobpm/nano-workforce/compare/v0.52.0...v0.53.0) (2026-08-13)


### Features

* relay ring + transcript store agentic family (H3) ([#162](https://github.com/nanobpm/nano-workforce/issues/162)) ([f629526](https://github.com/nanobpm/nano-workforce/commit/f62952698fa3cfb3321e60fdce61fdb1f13ca9d6)), closes [#142](https://github.com/nanobpm/nano-workforce/issues/142) [#143](https://github.com/nanobpm/nano-workforce/issues/143) [#146](https://github.com/nanobpm/nano-workforce/issues/146) [#streams](https://github.com/nanobpm/nano-workforce/issues/streams)

# [0.52.0](https://github.com/nanobpm/nano-workforce/compare/v0.51.0...v0.52.0) (2026-08-13)


### Features

* presence + registry family over app.data (H1) ([#161](https://github.com/nanobpm/nano-workforce/issues/161)) ([6666ff1](https://github.com/nanobpm/nano-workforce/commit/6666ff148d02bc0f7ae9740511fdc62bbe9c2e70)), closes [#142](https://github.com/nanobpm/nano-workforce/issues/142) [#152](https://github.com/nanobpm/nano-workforce/issues/152) [#152](https://github.com/nanobpm/nano-workforce/issues/152) [#144](https://github.com/nanobpm/nano-workforce/issues/144)

# [0.51.0](https://github.com/nanobpm/nano-workforce/compare/v0.50.0...v0.51.0) (2026-08-13)


### Features

* mount agentic channel hub + family-registration seam (H0) ([#154](https://github.com/nanobpm/nano-workforce/issues/154)) ([96a679e](https://github.com/nanobpm/nano-workforce/commit/96a679e0843c76bf93940f09eef1c6c642a4ebed)), closes [#142](https://github.com/nanobpm/nano-workforce/issues/142) [#143](https://github.com/nanobpm/nano-workforce/issues/143) [#isMounted](https://github.com/nanobpm/nano-workforce/issues/isMounted)

# [0.50.0](https://github.com/nanobpm/nano-workforce/compare/v0.49.0...v0.50.0) (2026-08-12)


### Features

* **merge:** adopt @nanobpm/urban/effect matchTags for exhaustive land dispatch ([#139](https://github.com/nanobpm/nano-workforce/issues/139)) ([c251763](https://github.com/nanobpm/nano-workforce/commit/c251763a050858ea610ce45e59a34f859163c29c)), closes [nano-ide#215](https://github.com/nano-ide/issues/215)

# [0.49.0](https://github.com/nanobpm/nano-workforce/compare/v0.48.2...v0.49.0) (2026-08-12)


### Features

* **ui:** per-epic operator workspace with live wave progress ([#138](https://github.com/nanobpm/nano-workforce/issues/138)) ([127888d](https://github.com/nanobpm/nano-workforce/commit/127888d5d2b66e1e9d1c85d015cbd65f3696216f)), closes [#137](https://github.com/nanobpm/nano-workforce/issues/137) [nanobpm/nano-workforce#137](https://github.com/nanobpm/nano-workforce/issues/137) [nanobpm/nano-ide#213](https://github.com/nanobpm/nano-ide/issues/213) [nanobpm/nano-ide#214](https://github.com/nanobpm/nano-ide/issues/214)

## [0.48.2](https://github.com/nanobpm/nano-workforce/compare/v0.48.1...v0.48.2) (2026-08-12)


### Bug Fixes

* **merge-loop:** reconcile from ground truth instead of escalating on a missing agent status ([#135](https://github.com/nanobpm/nano-workforce/issues/135)) ([6861cbe](https://github.com/nanobpm/nano-workforce/commit/6861cbe160d0aebb903924f5aaf67f9c90adac6d)), closes [#134](https://github.com/nanobpm/nano-workforce/issues/134)

## [0.48.1](https://github.com/nanobpm/nano-workforce/compare/v0.48.0...v0.48.1) (2026-08-12)


### Bug Fixes

* **ui:** remove duplicate "Plans (agent fleet)" section from the Convergence page ([#136](https://github.com/nanobpm/nano-workforce/issues/136)) ([7eb836a](https://github.com/nanobpm/nano-workforce/commit/7eb836a47888d5c29a716d15596bd8a2b29e448c))

# [0.48.0](https://github.com/nanobpm/nano-workforce/compare/v0.47.0...v0.48.0) (2026-08-12)


### Features

* **pages:** render PR incident as a red badge on the home grid ([#132](https://github.com/nanobpm/nano-workforce/issues/132)) ([7a58015](https://github.com/nanobpm/nano-workforce/commit/7a58015676b8d0ca6ec7b28c7943504b5f3dfb0e)), closes [#94](https://github.com/nanobpm/nano-workforce/issues/94)

# [0.47.0](https://github.com/nanobpm/nano-workforce/compare/v0.46.2...v0.47.0) (2026-08-12)


### Features

* **ui:** Agent Instructions button (copy-paste agent prompt) ([#126](https://github.com/nanobpm/nano-workforce/issues/126)) ([4c022ab](https://github.com/nanobpm/nano-workforce/commit/4c022abcbaa90501cacc27ac0b9c8d77b3f81df1)), closes [nanobpm/nano-ide#196](https://github.com/nanobpm/nano-ide/issues/196)

## [0.46.2](https://github.com/nanobpm/nano-workforce/compare/v0.46.1...v0.46.2) (2026-08-12)


### Bug Fixes

* **prompts:** make merge-phase agents emit a machine-readable result ([#133](https://github.com/nanobpm/nano-workforce/issues/133)) ([6584092](https://github.com/nanobpm/nano-workforce/commit/6584092b3ef8f15159c024c080b312ead7484076)), closes [Magikcraft/nano-bpm#746](https://github.com/Magikcraft/nano-bpm/issues/746)

## [0.46.1](https://github.com/nanobpm/nano-workforce/compare/v0.46.0...v0.46.1) (2026-08-12)


### Bug Fixes

* **trial-merge:** durable "needs attention" resolution + robust escalation key ([#131](https://github.com/nanobpm/nano-workforce/issues/131)) ([71200e8](https://github.com/nanobpm/nano-workforce/commit/71200e814a8c035a79f1eec37303781c70b6e6c0))

# [0.46.0](https://github.com/nanobpm/nano-workforce/compare/v0.45.0...v0.46.0) (2026-08-12)


### Features

* add plan review escalation ([#128](https://github.com/nanobpm/nano-workforce/issues/128)) ([b67cc9e](https://github.com/nanobpm/nano-workforce/commit/b67cc9ebd84ef251e38e1e0fc332f712f82438c2)), closes [owner/repo#N](https://github.com/owner/repo/issues/N)

# [0.45.0](https://github.com/nanobpm/nano-workforce/compare/v0.44.1...v0.45.0) (2026-08-12)


### Features

* **plan:** pin an epic's base branch so the fleet lands on an integration branch ([#125](https://github.com/nanobpm/nano-workforce/issues/125)) ([1c3bfa1](https://github.com/nanobpm/nano-workforce/commit/1c3bfa1a1dbc212e31e510931766f46904dae1a3)), closes [#124](https://github.com/nanobpm/nano-workforce/issues/124) [nanobpm/nano-workforce#124](https://github.com/nanobpm/nano-workforce/issues/124)

## [0.44.1](https://github.com/nanobpm/nano-workforce/compare/v0.44.0...v0.44.1) (2026-08-11)


### Bug Fixes

* provision isolated agent workspaces via the c8ctl repository envelope ([#124](https://github.com/nanobpm/nano-workforce/issues/124)) ([79c999b](https://github.com/nanobpm/nano-workforce/commit/79c999bc34dd7984ceffd7746a4538705565f2a5))

# [0.44.0](https://github.com/nanobpm/nano-workforce/compare/v0.43.0...v0.44.0) (2026-08-11)


### Features

* **merge-loop:** wait on a blocking PR instead of escalating to a human ([#122](https://github.com/nanobpm/nano-workforce/issues/122)) ([aec738f](https://github.com/nanobpm/nano-workforce/commit/aec738f165df5a216b9094b4eb9b5b6d4a7ac419))

# [0.43.0](https://github.com/nanobpm/nano-workforce/compare/v0.42.0...v0.43.0) (2026-08-11)


### Features

* **api:** oneOf request bodies + structured logging (urban 0.42.0) ([#120](https://github.com/nanobpm/nano-workforce/issues/120)) ([ea7549b](https://github.com/nanobpm/nano-workforce/commit/ea7549bd4acb7cdd874fde0a8ccccbf1563b8e53)), closes [#119](https://github.com/nanobpm/nano-workforce/issues/119)

# [0.42.0](https://github.com/nanobpm/nano-workforce/compare/v0.41.0...v0.42.0) (2026-08-11)


### Features

* **ui:** checkbox to run convergence without auto-merge ([#121](https://github.com/nanobpm/nano-workforce/issues/121)) ([8883026](https://github.com/nanobpm/nano-workforce/commit/8883026d552855c8a25c526d22ef2aa83ac9f298)), closes [#115](https://github.com/nanobpm/nano-workforce/issues/115)

# [0.41.0](https://github.com/nanobpm/nano-workforce/compare/v0.40.2...v0.41.0) (2026-08-11)


### Features

* **api:** serve an agent operator guide at GET /app/api/agent ([#118](https://github.com/nanobpm/nano-workforce/issues/118)) ([6768407](https://github.com/nanobpm/nano-workforce/commit/67684075cfe4706db7dfc63f8c536990254a7480))

## [0.40.2](https://github.com/nanobpm/nano-workforce/compare/v0.40.1...v0.40.2) (2026-08-11)


### Bug Fixes

* **merge-loop:** escape wait-landed when a queued PR is evicted on conflict ([#117](https://github.com/nanobpm/nano-workforce/issues/117)) ([df7f850](https://github.com/nanobpm/nano-workforce/commit/df7f85050624f11490d715c90e054a5c7fb6d0fa)), closes [Magikcraft/nano-bpm#727](https://github.com/Magikcraft/nano-bpm/issues/727)

## [0.40.1](https://github.com/nanobpm/nano-workforce/compare/v0.40.0...v0.40.1) (2026-08-11)


### Bug Fixes

* **convergence:** safe default for resultless review rounds ([#116](https://github.com/nanobpm/nano-workforce/issues/116)) ([de85188](https://github.com/nanobpm/nano-workforce/commit/de85188f57b69496596f4c41cf555c9f6f2090da))

# [0.40.0](https://github.com/nanobpm/nano-workforce/compare/v0.39.3...v0.40.0) (2026-08-11)


### Features

* **convergence:** per-request convergeOnly override to skip the merge-loop ([#115](https://github.com/nanobpm/nano-workforce/issues/115)) ([8840b23](https://github.com/nanobpm/nano-workforce/commit/8840b23e97ed56aaf43df20d3f9a97b00b7e865d))

## [0.39.3](https://github.com/nanobpm/nano-workforce/compare/v0.39.2...v0.39.3) (2026-08-11)


### Bug Fixes

* **merge-loop:** judge fresh-head-run by required checks, not rollup length ([#113](https://github.com/nanobpm/nano-workforce/issues/113)) ([a10c4c5](https://github.com/nanobpm/nano-workforce/commit/a10c4c5b3ee5c452591eeb6c6206c4815674959a))

## [0.39.2](https://github.com/nanobpm/nano-workforce/compare/v0.39.1...v0.39.2) (2026-08-11)


### Bug Fixes

* **merge:** recover PRs merged out-of-band instead of wedging in "merging" ([#112](https://github.com/nanobpm/nano-workforce/issues/112)) ([037d8aa](https://github.com/nanobpm/nano-workforce/commit/037d8aa2538b85f9c1b43927378f3578530a924e)), closes [Magikcraft/nano-bpm#723](https://github.com/Magikcraft/nano-bpm/issues/723)

## [0.39.1](https://github.com/nanobpm/nano-workforce/compare/v0.39.0...v0.39.1) (2026-08-10)


### Bug Fixes

* **openapi:** use 3.0 nullable idiom instead of 3.1 type-arrays ([#111](https://github.com/nanobpm/nano-workforce/issues/111)) ([28f40c8](https://github.com/nanobpm/nano-workforce/commit/28f40c891d48043ef7537158466bafdfb79b9792))

# [0.39.0](https://github.com/nanobpm/nano-workforce/compare/v0.38.0...v0.39.0) (2026-08-10)


### Features

* adopt urban 0.38.0 typed delegate registry for the OpenAPI surface ([#110](https://github.com/nanobpm/nano-workforce/issues/110)) ([fe62908](https://github.com/nanobpm/nano-workforce/commit/fe62908968c0bd707f8e2da58fa550cca9fbab5b))

# [0.38.0](https://github.com/nanobpm/nano-workforce/compare/v0.37.0...v0.38.0) (2026-08-10)


### Features

* migrate hooks to OpenAPI operations, one HTTP surface (ADR 0059) ([#109](https://github.com/nanobpm/nano-workforce/issues/109)) ([493d78c](https://github.com/nanobpm/nano-workforce/commit/493d78c5b58ba18098c7d458bd9538660eb2d0f3))

# [0.37.0](https://github.com/nanobpm/nano-workforce/compare/v0.36.0...v0.37.0) (2026-08-10)


### Features

* remove Deno — Node is the only runtime ([#108](https://github.com/nanobpm/nano-workforce/issues/108)) ([d077e9c](https://github.com/nanobpm/nano-workforce/commit/d077e9c94696e2030a2033ad53a05c86a4c18a3e)), closes [#test-assert](https://github.com/nanobpm/nano-workforce/issues/test-assert)

# [0.36.0](https://github.com/nanobpm/nano-workforce/compare/v0.35.2...v0.36.0) (2026-08-10)


### Features

* adopt Biome + GritQL ban-`as` lint gate ([#107](https://github.com/nanobpm/nano-workforce/issues/107)) ([38c16fb](https://github.com/nanobpm/nano-workforce/commit/38c16fb319e8c5d6b8c20faf95318de39b948a96)), closes [#105](https://github.com/nanobpm/nano-workforce/issues/105)

## [0.35.2](https://github.com/nanobpm/nano-workforce/compare/v0.35.1...v0.35.2) (2026-08-10)


### Bug Fixes

* **pages:** route-driven page actions via @nanobpm/urban@0.33.0 ([#106](https://github.com/nanobpm/nano-workforce/issues/106)) ([0ee4ab2](https://github.com/nanobpm/nano-workforce/commit/0ee4ab29aa8cfca6a04af6eb141a96d7878a6b1a))

## [0.35.1](https://github.com/nanobpm/nano-workforce/compare/v0.35.0...v0.35.1) (2026-08-10)


### Bug Fixes

* **api:** move OpenAPI base off the reserved /app page-runtime namespace ([#103](https://github.com/nanobpm/nano-workforce/issues/103)) ([6dfb77f](https://github.com/nanobpm/nano-workforce/commit/6dfb77ff82b532965c4a9823d771d46d4ffa920e)), closes [#102](https://github.com/nanobpm/nano-workforce/issues/102)

# [0.35.0](https://github.com/nanobpm/nano-workforce/compare/v0.34.0...v0.35.0) (2026-08-10)


### Features

* migrate externally-facing endpoints to the OpenAPI api surface ([#102](https://github.com/nanobpm/nano-workforce/issues/102)) ([5598e2c](https://github.com/nanobpm/nano-workforce/commit/5598e2ce5a8ec3dc241401714284ce8c94420f7a))

# [0.34.0](https://github.com/nanobpm/nano-workforce/compare/v0.33.1...v0.34.0) (2026-08-09)


### Features

* adopt @nanobpm/urban 0.31.0 (activate processExplorer status links) ([#101](https://github.com/nanobpm/nano-workforce/issues/101)) ([f2313ec](https://github.com/nanobpm/nano-workforce/commit/f2313ecd654b24860ae8f3f21eea791b4de290fb)), closes [#99](https://github.com/nanobpm/nano-workforce/issues/99) [#145](https://github.com/nanobpm/nano-workforce/issues/145) [#100](https://github.com/nanobpm/nano-workforce/issues/100)

## [0.33.1](https://github.com/nanobpm/nano-workforce/compare/v0.33.0...v0.33.1) (2026-08-09)


### Bug Fixes

* adopt Urban's built-in reconcile-aware cancel primitive ([#100](https://github.com/nanobpm/nano-workforce/issues/100)) ([e1aed94](https://github.com/nanobpm/nano-workforce/commit/e1aed94c29fc1ebd8ec0f5ca15d73e6ee723d276)), closes [nanobpm/nano-ide#144](https://github.com/nanobpm/nano-ide/issues/144)

# [0.33.0](https://github.com/nanobpm/nano-workforce/compare/v0.32.2...v0.33.0) (2026-08-09)


### Bug Fixes

* **pages:** move the epic submission form to the Epic tab ([#97](https://github.com/nanobpm/nano-workforce/issues/97)) ([da6db32](https://github.com/nanobpm/nano-workforce/commit/da6db32438d8b9fd9c04fea08ffe1f981728f314))


### Features

* **ops:** add GET /app/version endpoint for runtime identity ([#98](https://github.com/nanobpm/nano-workforce/issues/98)) ([538cf61](https://github.com/nanobpm/nano-workforce/commit/538cf615cf0f9b34cdb6417346e045fc6131423e))
* **pages:** link status column to the process explorer ([#99](https://github.com/nanobpm/nano-workforce/issues/99)) ([7f19a29](https://github.com/nanobpm/nano-workforce/commit/7f19a298b4c8c427c593a9d71181192bcac4a896))

## [0.32.2](https://github.com/nanobpm/nano-workforce/compare/v0.32.1...v0.32.2) (2026-08-09)


### Bug Fixes

* heal missing pull_requests FK parent before child writes ([#93](https://github.com/nanobpm/nano-workforce/issues/93)) ([896c1f7](https://github.com/nanobpm/nano-workforce/commit/896c1f7a71098463c581816ffc2821af196f779e)), closes [owner/repo#N](https://github.com/owner/repo/issues/N)

## [0.32.1](https://github.com/nanobpm/nano-workforce/compare/v0.32.0...v0.32.1) (2026-08-09)


### Bug Fixes

* **cancel:** reconcile terminated Epic/plan runs via instanceTracking ([#96](https://github.com/nanobpm/nano-workforce/issues/96)) ([3d0c5ba](https://github.com/nanobpm/nano-workforce/commit/3d0c5ba1b8bb9bd0c28432323b1867a7c86d1835))

# [0.32.0](https://github.com/nanobpm/nano-workforce/compare/v0.31.0...v0.32.0) (2026-08-09)


### Features

* **poller:** surface technical incidents on the PR row ([#95](https://github.com/nanobpm/nano-workforce/issues/95)) ([596153c](https://github.com/nanobpm/nano-workforce/commit/596153c0f58a0d511f4a7bac66896dab98a6a5c8)), closes [#94](https://github.com/nanobpm/nano-workforce/issues/94)

# [0.31.0](https://github.com/nanobpm/nano-workforce/compare/v0.30.0...v0.31.0) (2026-08-09)


### Bug Fixes

* **retro:** record a blocked retro when the retro process fails to start ([#92](https://github.com/nanobpm/nano-workforce/issues/92)) ([22bf171](https://github.com/nanobpm/nano-workforce/commit/22bf17114160bcd269b26fe635afdcc44c249dbe)), closes [#84](https://github.com/nanobpm/nano-workforce/issues/84)
* surface no-op plan-fanout epics as incidents instead of green ([#86](https://github.com/nanobpm/nano-workforce/issues/86)) ([#88](https://github.com/nanobpm/nano-workforce/issues/88)) ([8178aad](https://github.com/nanobpm/nano-workforce/commit/8178aad61fbf409990d331a4b08c786782d44cd1))


### Features

* **retro:** fold plan-review trace and task outcomes into the retro digest ([#91](https://github.com/nanobpm/nano-workforce/issues/91)) ([00d37e5](https://github.com/nanobpm/nano-workforce/commit/00d37e5a8c19238736d14b46401e7a3a41ee2083)), closes [#84](https://github.com/nanobpm/nano-workforce/issues/84) [#87](https://github.com/nanobpm/nano-workforce/issues/87) [#90](https://github.com/nanobpm/nano-workforce/issues/90)
* surface plan_reviews audit trace on epic and home pages ([#89](https://github.com/nanobpm/nano-workforce/issues/89)) ([2abaa25](https://github.com/nanobpm/nano-workforce/commit/2abaa253ac5bdd4d31a7bee1a0de412e5df56aae)), closes [#87](https://github.com/nanobpm/nano-workforce/issues/87) [#87](https://github.com/nanobpm/nano-workforce/issues/87) [#87](https://github.com/nanobpm/nano-workforce/issues/87) [#87](https://github.com/nanobpm/nano-workforce/issues/87) [#87](https://github.com/nanobpm/nano-workforce/issues/87)

# [0.30.0](https://github.com/nanobpm/nano-workforce/compare/v0.29.0...v0.30.0) (2026-08-09)


### Features

* **retro:** epic retrospective workflow that promotes shared learnings ([#84](https://github.com/nanobpm/nano-workforce/issues/84)) ([306e46f](https://github.com/nanobpm/nano-workforce/commit/306e46ff333bc5baff199713bf3a71f0c294e897)), closes [#82](https://github.com/nanobpm/nano-workforce/issues/82)

# [0.29.0](https://github.com/nanobpm/nano-workforce/compare/v0.28.0...v0.29.0) (2026-08-08)


### Features

* **app:** page nav bar + urban 0.28.0 multi-page navigation ([#83](https://github.com/nanobpm/nano-workforce/issues/83)) ([4011598](https://github.com/nanobpm/nano-workforce/commit/40115981211d4f50d6243ddf990c668e1a75c60c))

# [0.28.0](https://github.com/nanobpm/nano-workforce/compare/v0.27.0...v0.28.0) (2026-08-08)


### Features

* **blackboard:** first-class 'learning' kind for shared gotchas ([#82](https://github.com/nanobpm/nano-workforce/issues/82)) ([35ff09d](https://github.com/nanobpm/nano-workforce/commit/35ff09dce4a46dab03811fa5657828ca1f027c7c))

# [0.27.0](https://github.com/nanobpm/nano-workforce/compare/v0.26.0...v0.27.0) (2026-08-08)


### Features

* adopt @nanobpm/urban 0.27.0 for the themed console embed ([#81](https://github.com/nanobpm/nano-workforce/issues/81)) ([11ffecb](https://github.com/nanobpm/nano-workforce/commit/11ffecb3897a1ba5d57a9cda49f6859648c66f85)), closes [122/#123](https://github.com/nanobpm/nano-workforce/issues/123)

# [0.26.0](https://github.com/jwulf/urban-pr-review/compare/v0.25.0...v0.26.0) (2026-08-08)


### Features

* **cancel:** cooperative abandon check — a cancelled run makes no side effect ([#77](https://github.com/jwulf/urban-pr-review/issues/77)) ([11b0155](https://github.com/jwulf/urban-pr-review/commit/11b0155c0bd1ecadba7ac286317a2c5723a7d475)), closes [#76](https://github.com/jwulf/urban-pr-review/issues/76)

# [0.25.0](https://github.com/jwulf/urban-pr-review/compare/v0.24.0...v0.25.0) (2026-08-07)


### Features

* rebrand to "Nano Workforce" with a shipped app icon ([#71](https://github.com/jwulf/urban-pr-review/issues/71)) ([3fb5386](https://github.com/jwulf/urban-pr-review/commit/3fb53863def6e7525401ddb0280a15ab9c81aae6)), closes [#638](https://github.com/jwulf/urban-pr-review/issues/638)

# [0.24.0](https://github.com/jwulf/urban-pr-review/compare/v0.23.0...v0.24.0) (2026-08-07)


### Features

* **console:** epic pane — wave state × conflict graph (D10) ([#75](https://github.com/jwulf/urban-pr-review/issues/75)) ([54c9b5b](https://github.com/jwulf/urban-pr-review/commit/54c9b5bfb84ebcce435646191a27f07e78d28b45))

# [0.23.0](https://github.com/jwulf/urban-pr-review/compare/v0.22.0...v0.23.0) (2026-08-07)


### Features

* **merge:** trial-merge integration gate for semantic conflicts (D3) ([#70](https://github.com/jwulf/urban-pr-review/issues/70)) ([22b6f99](https://github.com/jwulf/urban-pr-review/commit/22b6f994757c359f9258ce873a6b052f967c9e47))

# [0.22.0](https://github.com/jwulf/urban-pr-review/compare/v0.21.0...v0.22.0) (2026-08-07)


### Features

* **merge:** serialize same-lane landings (D6) ([#68](https://github.com/jwulf/urban-pr-review/issues/68)) ([581d402](https://github.com/jwulf/urban-pr-review/commit/581d402c40ee43102a86a09d3e8c085eceb8c199)), closes [#67](https://github.com/jwulf/urban-pr-review/issues/67) [#49](https://github.com/jwulf/urban-pr-review/issues/49)

# [0.21.0](https://github.com/jwulf/urban-pr-review/compare/v0.20.0...v0.21.0) (2026-08-07)


### Features

* **coordination:** add waiting-for-lane task state (D7) ([#65](https://github.com/jwulf/urban-pr-review/issues/65)) ([2311b07](https://github.com/jwulf/urban-pr-review/commit/2311b07b1f93793cde801fad5bad7fcc793e52f2))

# [0.20.0](https://github.com/jwulf/urban-pr-review/compare/v0.19.0...v0.20.0) (2026-08-07)


### Features

* **merge:** reapply merge protocol on every landing attempt (D9) ([#66](https://github.com/jwulf/urban-pr-review/issues/66)) ([5bb4291](https://github.com/jwulf/urban-pr-review/commit/5bb42914589ad138afc5270b56af155b5ab2f4fb))

# [0.19.0](https://github.com/jwulf/urban-pr-review/compare/v0.18.0...v0.19.0) (2026-08-07)


### Features

* **merge:** guard against landing a PR into a dead-end base branch ([#60](https://github.com/jwulf/urban-pr-review/issues/60)) ([#61](https://github.com/jwulf/urban-pr-review/issues/61)) ([e108598](https://github.com/jwulf/urban-pr-review/commit/e108598b1f46b1a0d85c0a4689adb25be301ef2c)), closes [#54](https://github.com/jwulf/urban-pr-review/issues/54)

# [0.18.0](https://github.com/jwulf/urban-pr-review/compare/v0.17.0...v0.18.0) (2026-08-07)


### Features

* **coordination:** merge-exclusion graph + file-overlap conflict-scan (D1/D2) ([#59](https://github.com/jwulf/urban-pr-review/issues/59)) ([538ed94](https://github.com/jwulf/urban-pr-review/commit/538ed9448870abd99b5f2d82e14477a6bd299f97))

# [0.17.0](https://github.com/jwulf/urban-pr-review/compare/v0.16.0...v0.17.0) (2026-08-07)


### Features

* **coordination:** structured scope/impl-change report from implementers ([#55](https://github.com/jwulf/urban-pr-review/issues/55)) ([#56](https://github.com/jwulf/urban-pr-review/issues/56)) ([13b62c2](https://github.com/jwulf/urban-pr-review/commit/13b62c25052e2132ad677fec337dc7b2ca6997d3)), closes [#49](https://github.com/jwulf/urban-pr-review/issues/49) [nano-bpm#614](https://github.com/nano-bpm/issues/614) [#624](https://github.com/jwulf/urban-pr-review/issues/624) [#54](https://github.com/jwulf/urban-pr-review/issues/54)

# [0.16.0](https://github.com/jwulf/urban-pr-review/compare/v0.15.0...v0.16.0) (2026-08-07)


### Features

* **coordination:** epic blackboard — Tier 2 midflight coordination ([#54](https://github.com/jwulf/urban-pr-review/issues/54)) ([c873b63](https://github.com/jwulf/urban-pr-review/commit/c873b6309721d0e66d5be5c87d2a6df9896bf391)), closes [#52](https://github.com/jwulf/urban-pr-review/issues/52) [51/#53](https://github.com/jwulf/urban-pr-review/issues/53) [#42](https://github.com/jwulf/urban-pr-review/issues/42) [#53](https://github.com/jwulf/urban-pr-review/issues/53)

# [0.15.0](https://github.com/jwulf/urban-pr-review/compare/v0.14.3...v0.15.0) (2026-08-07)


### Features

* **coordination:** epic blackboard — Tier 1 dispatch/resume channel ([#53](https://github.com/jwulf/urban-pr-review/issues/53)) ([2dcfb8a](https://github.com/jwulf/urban-pr-review/commit/2dcfb8a5e1bd7beb89d174e646d40d610462365a)), closes [#51](https://github.com/jwulf/urban-pr-review/issues/51) [#49](https://github.com/jwulf/urban-pr-review/issues/49) [Magikcraft/nano-bpm#614](https://github.com/Magikcraft/nano-bpm/issues/614) [#52](https://github.com/jwulf/urban-pr-review/issues/52)

## [0.14.3](https://github.com/jwulf/urban-pr-review/compare/v0.14.2...v0.14.3) (2026-08-07)


### Bug Fixes

* **merge-loop:** add senior:rebase remediation arm ([#42](https://github.com/jwulf/urban-pr-review/issues/42)) ([#50](https://github.com/jwulf/urban-pr-review/issues/50)) ([a8195a4](https://github.com/jwulf/urban-pr-review/commit/a8195a49dae77868e1eb31a17aa32e2dfc3bc0a1))

## [0.14.2](https://github.com/jwulf/urban-pr-review/compare/v0.14.1...v0.14.2) (2026-08-06)


### Bug Fixes

* **review-round:** idempotent, non-destructive review re-request (unwedges [#35](https://github.com/jwulf/urban-pr-review/issues/35) class) ([#47](https://github.com/jwulf/urban-pr-review/issues/47)) ([7b9a391](https://github.com/jwulf/urban-pr-review/commit/7b9a391119be748344852ebb562cee39be6da8c9)), closes [#48](https://github.com/jwulf/urban-pr-review/issues/48)

## [0.14.1](https://github.com/jwulf/urban-pr-review/compare/v0.14.0...v0.14.1) (2026-08-06)


### Bug Fixes

* **plan-fanout:** keep template tokens out of XML comments ([#40](https://github.com/jwulf/urban-pr-review/issues/40)) ([46cad5a](https://github.com/jwulf/urban-pr-review/commit/46cad5a97dfb2fec0efbadf1514fe3cc75121775))
* **review:** give agents the exact Copilot review-request command ([#45](https://github.com/jwulf/urban-pr-review/issues/45)) ([2fda65c](https://github.com/jwulf/urban-pr-review/commit/2fda65c7bf924d8273c1104453f5b5512afb4e05)), closes [Magikcraft/nano-bpm#610](https://github.com/Magikcraft/nano-bpm/issues/610)

# [0.14.0](https://github.com/jwulf/urban-pr-review/compare/v0.13.0...v0.14.0) (2026-08-06)


### Features

* **merge:** execute a per-repo merge protocol (fresh head run + [@mergifyio](https://github.com/mergifyio) queue) ([#44](https://github.com/jwulf/urban-pr-review/issues/44)) ([712a0eb](https://github.com/jwulf/urban-pr-review/commit/712a0eb212616152a13a23b2306bebc19349746d)), closes [#43](https://github.com/jwulf/urban-pr-review/issues/43)

# [0.13.0](https://github.com/jwulf/urban-pr-review/compare/v0.12.4...v0.13.0) (2026-08-06)


### Features

* **pages:** make the pull-request list collapsible, remembered across sessions ([#41](https://github.com/jwulf/urban-pr-review/issues/41)) ([62e9249](https://github.com/jwulf/urban-pr-review/commit/62e924949b109f14657d103f1b69c9535ce3f205))

## [0.12.4](https://github.com/jwulf/urban-pr-review/compare/v0.12.3...v0.12.4) (2026-08-06)


### Bug Fixes

* **escalation:** make no-result rounds recoverable from the UI ([#38](https://github.com/jwulf/urban-pr-review/issues/38)) ([b7259a0](https://github.com/jwulf/urban-pr-review/commit/b7259a042fddfeee4f6bce90461e171afda5dc9f)), closes [597/#599](https://github.com/jwulf/urban-pr-review/issues/599)

## [0.12.3](https://github.com/jwulf/urban-pr-review/compare/v0.12.2...v0.12.3) (2026-08-06)


### Bug Fixes

* **prompts:** deliver agent base prompts as a variable bridge (unblock review resubmit) ([#37](https://github.com/jwulf/urban-pr-review/issues/37)) ([6ae1c05](https://github.com/jwulf/urban-pr-review/commit/6ae1c057c947b4251d5f390fb3beed4ffa61125f)), closes [#36](https://github.com/jwulf/urban-pr-review/issues/36) [#31](https://github.com/jwulf/urban-pr-review/issues/31) [597/#599](https://github.com/jwulf/urban-pr-review/issues/599) [#36](https://github.com/jwulf/urban-pr-review/issues/36)

## [0.12.2](https://github.com/jwulf/urban-pr-review/compare/v0.12.1...v0.12.2) (2026-08-06)


### Bug Fixes

* adopt urban 0.22 for {{template}} substitution + guard prompt-less agents ([#35](https://github.com/jwulf/urban-pr-review/issues/35)) ([6ad92c1](https://github.com/jwulf/urban-pr-review/commit/6ad92c1d1c73c87e43efc49958a5b9a41debfb13)), closes [#34](https://github.com/jwulf/urban-pr-review/issues/34) [#597](https://github.com/jwulf/urban-pr-review/issues/597) [#599](https://github.com/jwulf/urban-pr-review/issues/599) [#31](https://github.com/jwulf/urban-pr-review/issues/31) [#106](https://github.com/jwulf/urban-pr-review/issues/106) [jwulf/urban-pr-review#34](https://github.com/jwulf/urban-pr-review/issues/34)

## [0.12.1](https://github.com/jwulf/urban-pr-review/compare/v0.12.0...v0.12.1) (2026-08-05)


### Bug Fixes

* adopt @nanobpm/urban 0.21.0 (grid row-detail collapse) + add Renovate ([#33](https://github.com/jwulf/urban-pr-review/issues/33)) ([7d75b46](https://github.com/jwulf/urban-pr-review/commit/7d75b46c443e75477aab78ee576ef94c02d182ce))

# [0.12.0](https://github.com/jwulf/urban-pr-review/compare/v0.11.0...v0.12.0) (2026-08-05)


### Features

* harden review-wait against permanent stalls ([#32](https://github.com/jwulf/urban-pr-review/issues/32)) ([8303357](https://github.com/jwulf/urban-pr-review/commit/83033579a382e7d235dc8f248c821150a29ea121))

# [0.11.0](https://github.com/jwulf/urban-pr-review/compare/v0.10.0...v0.11.0) (2026-08-05)


### Features

* model-authored template-header prompts + senior:fix-ci auto-fix loop ([#31](https://github.com/jwulf/urban-pr-review/issues/31)) ([761213a](https://github.com/jwulf/urban-pr-review/commit/761213ae65a26e29594bca8ad0e78a48c435d8c0)), closes [nano-ide#106](https://github.com/nano-ide/issues/106) [jwulf/urban-pr-review#29](https://github.com/jwulf/urban-pr-review/issues/29)

# [0.10.0](https://github.com/jwulf/urban-pr-review/compare/v0.9.0...v0.10.0) (2026-08-05)


### Features

* gate a wave's implementation on the prior wave merging ([#30](https://github.com/jwulf/urban-pr-review/issues/30)) ([6f07fc4](https://github.com/jwulf/urban-pr-review/commit/6f07fc4771fc797ea5d61cd1c17aafce9f1c2dda))

# [0.9.0](https://github.com/jwulf/urban-pr-review/compare/v0.8.0...v0.9.0) (2026-08-05)


### Features

* configurable review-round cap (default 20) + submit-form field ([#27](https://github.com/jwulf/urban-pr-review/issues/27)) ([ee8e314](https://github.com/jwulf/urban-pr-review/commit/ee8e3140b15b02cf0a8a1f268187f539debfe211))

# [0.8.0](https://github.com/jwulf/urban-pr-review/compare/v0.7.0...v0.8.0) (2026-08-05)


### Features

* adversarial plan-review gate before fan-out dispatch ([#26](https://github.com/jwulf/urban-pr-review/issues/26)) ([1634c80](https://github.com/jwulf/urban-pr-review/commit/1634c80dfe0953f9a6739b8690ad0c5b7a990c74))

# [0.7.0](https://github.com/jwulf/urban-pr-review/compare/v0.6.0...v0.7.0) (2026-08-04)


### Features

* mixed sequential + parallel plan fan-out via dependency waves ([#21](https://github.com/jwulf/urban-pr-review/issues/21)) ([ee67032](https://github.com/jwulf/urban-pr-review/commit/ee6703235e081a8c20f2e8b7d76ebc2282450f51)), closes [#20](https://github.com/jwulf/urban-pr-review/issues/20) [#20](https://github.com/jwulf/urban-pr-review/issues/20)

# [0.6.0](https://github.com/jwulf/urban-pr-review/compare/v0.5.0...v0.6.0) (2026-08-04)


### Features

* make PR list entries clickable new-tab links ([#19](https://github.com/jwulf/urban-pr-review/issues/19)) ([cd73a02](https://github.com/jwulf/urban-pr-review/commit/cd73a0276f33ccafdd6e2f28d0d55bd40abc6b90))

# [0.5.0](https://github.com/jwulf/urban-pr-review/compare/v0.4.0...v0.5.0) (2026-08-04)


### Features

* plan-fanout — decompose an issue into a fleet of PRs ([#14](https://github.com/jwulf/urban-pr-review/issues/14)) ([#17](https://github.com/jwulf/urban-pr-review/issues/17)) ([462a8d7](https://github.com/jwulf/urban-pr-review/commit/462a8d7fd1360db8a1f5f7ae65dd2ff86dfc8b5a))

# [0.4.0](https://github.com/jwulf/urban-pr-review/compare/v0.3.1...v0.4.0) (2026-08-03)


### Features

* GET /app/status + cancel-by-prKey affordances ([#12](https://github.com/jwulf/urban-pr-review/issues/12)) ([9fbe066](https://github.com/jwulf/urban-pr-review/commit/9fbe066992b18529b485324b476ef031b4814565))

## [0.3.1](https://github.com/jwulf/urban-pr-review/compare/v0.3.0...v0.3.1) (2026-08-03)


### Bug Fixes

* **deps:** bump @nanobpm/urban to ^0.17.1 ([#11](https://github.com/jwulf/urban-pr-review/issues/11)) ([00d6a68](https://github.com/jwulf/urban-pr-review/commit/00d6a68e39d01369bd50784c846e97651a0022ac))

# [0.3.0](https://github.com/jwulf/urban-pr-review/compare/v0.2.1...v0.3.0) (2026-08-03)


### Features

* **poller:** read GitHub reviews via the host `gh` CLI ([#10](https://github.com/jwulf/urban-pr-review/issues/10)) ([d04c12e](https://github.com/jwulf/urban-pr-review/commit/d04c12e9de30276d2d6cae2405330146f2e9540f))

## [0.2.1](https://github.com/jwulf/urban-pr-review/compare/v0.2.0...v0.2.1) (2026-07-31)


### Bug Fixes

* add license, repository metadata, and marketplace manifest ([3382cfb](https://github.com/jwulf/urban-pr-review/commit/3382cfb404d5a76d8eec2f7cb1abd36cb889ef14))
