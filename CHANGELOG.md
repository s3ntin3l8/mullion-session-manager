# Changelog

## [0.3.110](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.109...v0.3.110) (2027-01-02)


### Features

* **sessions:** keep a session's title and let a child be detached ([#5072](https://github.com/s3ntin3l8/mullion-session-manager/issues/5072)) ([f9e0e9f](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9e0e9f944b70b4ab168cd45d71e8179c75b0908))
* **settings:** let agents change per-host settings and CLI auto-update ([f8020da](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8020dab0e5d249068f87f1ea2f595d1aedbae2b))
* **settings:** let agents use the same settings actions as the user ([f836bdb](https://github.com/s3ntin3l8/mullion-session-manager/commit/f836bdbd79288f45f388d29279293580f70731f5))


### Bug Fixes

* **devices:** keep the Android screen turned after Rotate ([#5067](https://github.com/s3ntin3l8/mullion-session-manager/issues/5067)) ([7a0539b](https://github.com/s3ntin3l8/mullion-session-manager/commit/7a0539b756903d969f179cd7bfa5a548be65802c))

## [0.3.109](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.108...v0.3.109) (2027-01-02)


### Features

* **sessions:** make restoring after a reboot visible and keep the conversation ([#5068](https://github.com/s3ntin3l8/mullion-session-manager/issues/5068)) ([f92f43b](https://github.com/s3ntin3l8/mullion-session-manager/commit/f92f43b17a9b051407873a344deef90d2ccb20c2))
* **settings:** one page per agent, CLI installs and updates, and a smaller settings core ([#5008](https://github.com/s3ntin3l8/mullion-session-manager/issues/5008)) ([b53592b](https://github.com/s3ntin3l8/mullion-session-manager/commit/b53592b9c9f6d5a6ac66d1cb40d2e2d2075ebbe1))
* **terminal:** let an Android keyboard autocorrect in agent sessions ([#5070](https://github.com/s3ntin3l8/mullion-session-manager/issues/5070)) ([6938773](https://github.com/s3ntin3l8/mullion-session-manager/commit/693877349c4aa99563d5396133fc22340579207c))


### Bug Fixes

* **sessions:** side sessions and Continue in lose the source's skip-permissions mode ([1e422e2](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e422e2323dba935222173928ba1e96229bc9688))
* **tasks:** a login shell's profile puts another gh ahead of Mullion's wrapper ([cc513ff](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc513ff1f87c81a72d77518cf2c36ba92a6d0a45))
* **tasks:** hold a codex task when its remote host has not approved Mullion's hooks ([4dfa083](https://github.com/s3ntin3l8/mullion-session-manager/commit/4dfa0835fbb7ac648fb25aaab3d78d67c3abe4c7))
* **terminal:** make taps work on a phone again and stop its text shrinking ([#5069](https://github.com/s3ntin3l8/mullion-session-manager/issues/5069)) ([7e44ec5](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e44ec55dbecc7eee0c443243ba4ed978fa06bf5))

## [0.3.108](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.107...v0.3.108) (2027-01-01)


### Features

* **tasks:** use the next provider when one reaches its usage limit ([d3edc6a](https://github.com/s3ntin3l8/mullion-session-manager/commit/d3edc6ae8439bd6416d1407a6a2be979ee3126e2))
* **voice:** open the microphone when the CLI's dictation starts ([#4974](https://github.com/s3ntin3l8/mullion-session-manager/issues/4974)) ([e9580ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/e9580ae8f2949acb519901338e3f29074fbfa35f))


### Bug Fixes

* **previews:** a feature build's preview starts fresh at each preview stop ([8826111](https://github.com/s3ntin3l8/mullion-session-manager/commit/88261113d56992143dbf18900c621d1ff60c788c))
* **tasks:** a feature build checks CI before it merges a part or shows a preview ([fe38755](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe3875541a91fbbd13a580ba1d4471f7acb776f6))
* **tasks:** a finished feature build leaves its sub-issues on the board ([9a88e3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a88e3ea4b19760c7809bb50f37514c85976f389))
* **tasks:** the tasks-claim-prerequisites visual scene finds no Claim button ([d959dd4](https://github.com/s3ntin3l8/mullion-session-manager/commit/d959dd4a6c2a4224eea06596dae38bd5d34529f4))

## [0.3.107](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.106...v0.3.107) (2026-12-31)


### Features

* **settings:** set a model per tier and a tier per step ([9083df0](https://github.com/s3ntin3l8/mullion-session-manager/commit/9083df0a13580c8061dc68226dbf919add873b12))
* **tasks:** choose a tier for each part of a feature build ([13c44a7](https://github.com/s3ntin3l8/mullion-session-manager/commit/13c44a737de82468e7d4355ffd411e4909d0dd83))
* **tasks:** choose a tier for one task ([4455b2b](https://github.com/s3ntin3l8/mullion-session-manager/commit/4455b2b63493bf160d6439b2b64e4f20eaad1be7))
* **tasks:** show the Ready column as the queue ([203f399](https://github.com/s3ntin3l8/mullion-session-manager/commit/203f399423fe63f9fa17331bb811a03a3420376c))
* **voice:** let Claude Code and agy dictation use the browser's microphone ([32e0215](https://github.com/s3ntin3l8/mullion-session-manager/commit/32e02151814b46fc0dda7bba0ac31f13cd646ff3))
* **voice:** share the browser's microphone with a session ([7c6b957](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c6b957749d7b7be3ab0abe1c9ff1b485147c272))
* **voice:** show the whole dictation in a floating card ([#4954](https://github.com/s3ntin3l8/mullion-session-manager/issues/4954)) ([1036e54](https://github.com/s3ntin3l8/mullion-session-manager/commit/1036e543b6af8ef0d368207c4b7ffc331c26b934))


### Bug Fixes

* **windows:** investigate the job-pool test finding the first outer-job session outside its slot ([3967fa4](https://github.com/s3ntin3l8/mullion-session-manager/commit/3967fa45aace144af565529247cff5fd83c46abd))

## [0.3.106](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.105...v0.3.106) (2026-12-31)


### Features

* **tasks:** record token usage for agy, opencode and mcode sessions ([d250a6f](https://github.com/s3ntin3l8/mullion-session-manager/commit/d250a6f273d3299a60d5cef91af70a6fcf355428)), refs [#4157](https://github.com/s3ntin3l8/mullion-session-manager/issues/4157)


### Bug Fixes

* **sessions:** stop silence from reading a session with background work as needs_input ([#4934](https://github.com/s3ntin3l8/mullion-session-manager/issues/4934)) ([1c325b3](https://github.com/s3ntin3l8/mullion-session-manager/commit/1c325b3ec124ec32cde872cd5808f944d6891393))
* **settings:** offer Grok's Auto model in the model pickers ([#4932](https://github.com/s3ntin3l8/mullion-session-manager/issues/4932)) ([22085ac](https://github.com/s3ntin3l8/mullion-session-manager/commit/22085ac44f7e2f7b7bc802930b69d19ab12b35e8))
* **tasks:** a feature build stalls when Mullion restarts while its children are working ([af698ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/af698ead7e0ccb6d6036ef2b364696062026edea))
* **tasks:** fail a stalled worker whose agent takes no typed prompt ([9e91811](https://github.com/s3ntin3l8/mullion-session-manager/commit/9e9181164eb40d9c44cb213e167b75722f5bdcb4))
* **terminal:** move to the xterm.js 6.1 beta to stop garbled text ([#4937](https://github.com/s3ntin3l8/mullion-session-manager/issues/4937)) ([098e995](https://github.com/s3ntin3l8/mullion-session-manager/commit/098e9953301baa640e2eaa3e2107bcd915cf9054))


### Performance Improvements

* **git:** reuse git status and diff counts for 15 seconds ([d4d006a](https://github.com/s3ntin3l8/mullion-session-manager/commit/d4d006aecef987d1b5676e10ef0d365ab00cb4e3)), refs [#4924](https://github.com/s3ntin3l8/mullion-session-manager/issues/4924)

## [0.3.105](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.104...v0.3.105) (2026-12-30)


### Features

* **hosts:** show every agent CLI's status on every host, and re-check it on request ([c94b613](https://github.com/s3ntin3l8/mullion-session-manager/commit/c94b6131be89c72d671ecaac95385ce856000463))
* **uiux:** show the sub-issues of a planned feature build before it starts ([7a40968](https://github.com/s3ntin3l8/mullion-session-manager/commit/7a409685fba855f2b26c0d2cdafe65d3731132c0))


### Bug Fixes

* **hooks:** make mcode session hooks work on Windows hosts ([3cfcb1f](https://github.com/s3ntin3l8/mullion-session-manager/commit/3cfcb1f96808766c038768779b8767d1b6a8d23d))
* **sessions:** mcode's task summary no longer makes a working title read as idle ([6a32de3](https://github.com/s3ntin3l8/mullion-session-manager/commit/6a32de386d48d85640af7bba50f7de577cac5e91))
* **tasks:** read an epic's sub-issue counts from the webhook ([3681096](https://github.com/s3ntin3l8/mullion-session-manager/commit/36810962f29393691e96f254d101e17890bc44b2))
* **terminal:** a phone terminal sometimes renders with smaller cells than its font size ([173b27e](https://github.com/s3ntin3l8/mullion-session-manager/commit/173b27eab9b6b6db5a50c436abc9a2256d878dfa))
* **uiux:** tell a feature build's running parts from their progress ([347248e](https://github.com/s3ntin3l8/mullion-session-manager/commit/347248e788e24d2f8389f76d43274a9f8261d157))


### Performance Improvements

* **git:** use one lookup for the default branch instead of three ([2ac5cc9](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ac5cc97157b45280eb0d635b736365bbb2e1f62))

## [0.3.104](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.103...v0.3.104) (2026-12-30)


### Features

* **tasks:** show on GitHub when a part of a feature build is merged ([c8ebbce](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8ebbce839d5f97c04a473da052c215a06fcffd6))
* **tasks:** treat an epic with the task label as a planned feature build ([0658a07](https://github.com/s3ntin3l8/mullion-session-manager/commit/0658a07251826f0ca7291756174044298a311032))
* **uiux:** open a feature build's preview from its card and format the note ([9965c17](https://github.com/s3ntin3l8/mullion-session-manager/commit/9965c17f160963eabe93650ce915956f945e41c8))


### Bug Fixes

* **tasks:** count the child sessions of a feature build in its token usage ([43037c6](https://github.com/s3ntin3l8/mullion-session-manager/commit/43037c64ae158d85fad187c798d8115defd6828e)), refs [#4817](https://github.com/s3ntin3l8/mullion-session-manager/issues/4817)
* **tasks:** name the part of every child in a feature build's rounds ([fc79857](https://github.com/s3ntin3l8/mullion-session-manager/commit/fc79857f46213c80e0ff5f1d3778ce793fc0988f))
* **uiux:** give an epic's issue view one clear row of actions ([1e95d0d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e95d0d726f3268ba0424a6474fa8e3a38013ffc))
* **uiux:** show a feature build as one on its card and in the task detail ([8c0eb5b](https://github.com/s3ntin3l8/mullion-session-manager/commit/8c0eb5ba7d1765b1d5d18de9b7b07d83f3bfebbf)), refs [#4818](https://github.com/s3ntin3l8/mullion-session-manager/issues/4818)


### Performance Improvements

* **git:** read a project's branches with one git call instead of four ([9a66e3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a66e3a615bd0b0783172b1ecd1f8d0c93ecf9b8))

## [0.3.103](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.102...v0.3.103) (2026-12-29)


### Features

* **hooks:** point agents at show_html when a session starts ([#4853](https://github.com/s3ntin3l8/mullion-session-manager/issues/4853)) ([15c762a](https://github.com/s3ntin3l8/mullion-session-manager/commit/15c762ac3c49aa910f661a38ba54e3963f5ced40))
* **settings:** pass the extra MCP servers to Grok Build ([#4855](https://github.com/s3ntin3l8/mullion-session-manager/issues/4855)) ([9df35b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/9df35b5ed0192aecde2342ce2d2a02eeeb839886))
* **skills:** show Grok Build under Agent context and use its cube logo ([#4852](https://github.com/s3ntin3l8/mullion-session-manager/issues/4852)) ([ee67145](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee671451b4061003ee03de30b0bf323e20a71e0e))


### Bug Fixes

* **files:** refuse a scaffold entry that would replace the checkout itself ([#4858](https://github.com/s3ntin3l8/mullion-session-manager/issues/4858)) ([7f0caaf](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f0caaf4ab88b87bbdb6b03ce7a8c9fa4931c148))
* **skills:** keep the user's own mullion-named files and drop Gemini CLI ([#4862](https://github.com/s3ntin3l8/mullion-session-manager/issues/4862)) ([d5f3593](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5f3593fe85a5395f8cedb6941fc48b5be490e9f))
* **uiux:** default pane tab nests its close button inside role=tab ([a9c048e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a9c048eff8a71fa574ff26e65072d9014bddf10f))
* **uiux:** hide the child sessions of a task when task sessions are hidden ([90b29da](https://github.com/s3ntin3l8/mullion-session-manager/commit/90b29da8becefa252db4d29bc6045539d9d9ac23))

## [0.3.102](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.101...v0.3.102) (2026-12-29)


### Features

* **browser:** open the Browser pane's page in the system browser ([c2019cf](https://github.com/s3ntin3l8/mullion-session-manager/commit/c2019cffa680d977723a5f4244d9d8f33496f16f))
* **hooks:** detect Grok Build as an agent CLI ([#4833](https://github.com/s3ntin3l8/mullion-session-manager/issues/4833)) ([5cac02a](https://github.com/s3ntin3l8/mullion-session-manager/commit/5cac02a0caf555b4510d09af3d786993f92c16da))
* **hooks:** give Grok Build sessions Mullion's tools, guide and briefing ([#4847](https://github.com/s3ntin3l8/mullion-session-manager/issues/4847)) ([aa463b1](https://github.com/s3ntin3l8/mullion-session-manager/commit/aa463b1875a59a81cadb44f86baee5da2599223d))
* **hooks:** report Grok Build sessions' status and submit first prompts ([#4838](https://github.com/s3ntin3l8/mullion-session-manager/issues/4838)) ([7e132e4](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e132e408b8773f110931556ef98d3cf354312a5))
* **settings:** choose Grok Build models in Mullion ([#4846](https://github.com/s3ntin3l8/mullion-session-manager/issues/4846)) ([e7cfeae](https://github.com/s3ntin3l8/mullion-session-manager/commit/e7cfeae27a904e79dcdf11021117b78f5c1e44d5))


### Bug Fixes

* **dock:** give a preview control a port when it is started from the Dock ([66d2a79](https://github.com/s3ntin3l8/mullion-session-manager/commit/66d2a79acb2607da4e9458313bc04910ba8bc9f0))
* **dock:** open a running branch preview from the Dock and the Browser pane ([6dc5388](https://github.com/s3ntin3l8/mullion-session-manager/commit/6dc53887ce78198ed6554aebedbe7de0a2701a4b)), refs [#4840](https://github.com/s3ntin3l8/mullion-session-manager/issues/4840)
* **tasks:** ask for one preview of a feature build, when it is finished ([bc2044c](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc2044c4aa870c46f6b814fd0e8faa26ec740568))
* **uiux:** keep a pane's close button visible when its title is long ([cca2a8a](https://github.com/s3ntin3l8/mullion-session-manager/commit/cca2a8a2878b00ca5ead1e519755c1695b8f5c36))

## [0.3.101](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.100...v0.3.101) (2026-12-28)


### Bug Fixes

* **hosts:** let a person start a session on a host the placement flags exclude ([#4816](https://github.com/s3ntin3l8/mullion-session-manager/issues/4816)) ([e6a498b](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6a498bf5b6f4340bbc09cee5ca8bd14c393a501))
* **tasks:** collect every suggestion of an approving review instead of starting a suggestions round ([97deecc](https://github.com/s3ntin3l8/mullion-session-manager/commit/97deecc4fe9609617b54f8000d8d150420fae1ac)), refs [#4801](https://github.com/s3ntin3l8/mullion-session-manager/issues/4801)
* **tasks:** do not stop a feature build for a person without need ([35f46e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/35f46e761f27001fe752bb03de8d1a0680620c6d))
* **tasks:** keep the reason for a refreshed branch when merge is clicked while its checks run ([2eaed6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/2eaed6ee47a70eec40a92f78498359d13017b86d))
* **tasks:** keep the task list from scanning every task once per row ([#4800](https://github.com/s3ntin3l8/mullion-session-manager/issues/4800)) ([de2303c](https://github.com/s3ntin3l8/mullion-session-manager/commit/de2303ccc70e2796bdcef59d75745fdbe86c7365))
* **terminal:** let the terminal size follow the screen in use when two show a session ([2f761c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f761c79d2f9a73cc0ce584c7601a281ce74a668))
* **uiux:** let the feature-build demo screens render without GitHub access ([#4831](https://github.com/s3ntin3l8/mullion-session-manager/issues/4831)) ([fb51c35](https://github.com/s3ntin3l8/mullion-session-manager/commit/fb51c353ff4d22f7fb65c3a9895794feddfe2411))
* **uiux:** save a workspace layout as ratios and only when it really changed ([0406fed](https://github.com/s3ntin3l8/mullion-session-manager/commit/0406fedbf954fefea2f5b387206742d40b49b846))


### Performance Improvements

* **sessions:** stop reloading ended sessions and archived tasks on every refresh ([#4808](https://github.com/s3ntin3l8/mullion-session-manager/issues/4808)) ([87cd370](https://github.com/s3ntin3l8/mullion-session-manager/commit/87cd370c86b563a486210661c1a9dbe8f54a01bb))

## [0.3.100](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.99...v0.3.100) (2026-12-28)


### Features

* **hooks:** resume a Codex session after a host reboot ([e9774a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/e9774a044196bf6bf36294461e8ad3a3e650dd78))
* **macos:** recognise a reboot on macOS so sessions can be restored ([44ec190](https://github.com/s3ntin3l8/mullion-session-manager/commit/44ec19063963780f3dacfb28e8e1a13bb78aca61))
* **storage:** list and remove leftover worktree folders on agent hosts ([1d3fd10](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d3fd10ded286f7341056d0e40d1f32b898cc408))


### Bug Fixes

* **devices:** the first use after a restart can stop an emulator adb does not list yet ([3b69ec5](https://github.com/s3ntin3l8/mullion-session-manager/commit/3b69ec57f24c60875e10e1c3c0d83ccbe058ac40))
* **files:** flaky test, a binary reload is asserted before the response is handled ([33cd185](https://github.com/s3ntin3l8/mullion-session-manager/commit/33cd1853fe33c2cf7692fb00bdad12bfa7d75eb0))
* **git:** a pull is refused because of an untracked file such as .DS_Store ([104779f](https://github.com/s3ntin3l8/mullion-session-manager/commit/104779f47b7aa49a97683e8d688ac4dd7af3b546))
* **git:** back off a periodic fetch that fails for any reason, not only one that times out ([6bd50f5](https://github.com/s3ntin3l8/mullion-session-manager/commit/6bd50f544055f91bd1f45132d6b73d7178fd4991))
* **github:** keep outbound HTTP/2 off with a lint check and document the Node bug ([024c165](https://github.com/s3ntin3l8/mullion-session-manager/commit/024c165cfacba5c2422452c31f8f68ac4079b252))
* **hooks:** investigate the Claude trust key for a decomposed directory name on Linux ([ce49858](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce49858708b9a25704a845b374f0cde21aa4d4fc))
* **hooks:** make the Claude trust key match Claude's own casing on macOS ([b8325a6](https://github.com/s3ntin3l8/mullion-session-manager/commit/b8325a6912939e9e50391bd2367675f93a4e52f2))
* **hooks:** make the Claude trust write work on a Windows agent host ([#4791](https://github.com/s3ntin3l8/mullion-session-manager/issues/4791)) ([ca8a3a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca8a3a873b3443f178e96951935d6beec6523a68))
* **hosts:** the opencode model check ignores providers from a project's own config ([0c0bea1](https://github.com/s3ntin3l8/mullion-session-manager/commit/0c0bea1d79c93a7898482252889943a1ff6400c2))
* **opencode:** a turn end sent while Mullion restarts is lost ([5186e95](https://github.com/s3ntin3l8/mullion-session-manager/commit/5186e9545cbec9c191dffae65d921a099b1fc9b2))
* **opencode:** skipPermissions: false does not narrow an opencode child's posture ([11d7fdb](https://github.com/s3ntin3l8/mullion-session-manager/commit/11d7fdb9555dbbebc46ec7c9e015d908e5d99c3f))
* **previews:** do not let an open preview keep the server from shutting down ([#4777](https://github.com/s3ntin3l8/mullion-session-manager/issues/4777)) ([3c1c6c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c1c6c7c71de1b37d31ab978998c3edb0c43ff34)), refs [#4417](https://github.com/s3ntin3l8/mullion-session-manager/issues/4417)
* **previews:** forward the WebSocket subprotocol to the previewed dev server ([#4775](https://github.com/s3ntin3l8/mullion-session-manager/issues/4775)) ([67cb33d](https://github.com/s3ntin3l8/mullion-session-manager/commit/67cb33d7186fcb7b3967b94d4f6084f1d1eb9c5c)), refs [#4410](https://github.com/s3ntin3l8/mullion-session-manager/issues/4410)
* **previews:** the gateway session cookie and identity headers are forwarded to previewed sites ([3cbf89a](https://github.com/s3ntin3l8/mullion-session-manager/commit/3cbf89af84df8d6b48d5fa8992ce816789fb56a8))
* **scaffold:** keep an applied setup branch that was never pushed when setup is previewed again ([e12fd47](https://github.com/s3ntin3l8/mullion-session-manager/commit/e12fd472a707fab14e7209fb556453fd7aec8e2f))
* **scaffold:** keep scaffold content when two target paths are linked to one file ([d3117a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/d3117a8509391d96eeed7da257d25f9f65164f56))
* **sessions:** promote on a Windows-hosted session resolves its paths with the primary's POSIX rules ([eae49ca](https://github.com/s3ntin3l8/mullion-session-manager/commit/eae49cac5478d05f030b61b9bb0a203cab5daea9))
* **sessions:** remove dead session temp folders with read-only directories ([c284e20](https://github.com/s3ntin3l8/mullion-session-manager/commit/c284e20e7713cfd383679bb88a4b1d10f573b461)), refs [#4785](https://github.com/s3ntin3l8/mullion-session-manager/issues/4785)
* **tasks:** auto-approve must not complete a task whose review a human re-requested meanwhile ([8f3871e](https://github.com/s3ntin3l8/mullion-session-manager/commit/8f3871ecd4b73526ab73305d648d458cfb5d3a5f))
* **tasks:** the merge sweep must re-read a task before merging so a sent-back task is not merged ([933b6a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/933b6a8c2b64d544bede68e11d27889bf9a992fe))
* **terminal:** ask before opening a wrapped link that may be cut off ([24d8c75](https://github.com/s3ntin3l8/mullion-session-manager/commit/24d8c7506989ee37f56e36a34c6b906ea1e538c7))
* **windows:** investigate the job-handle test finding the orphan process dead ([8e5f57a](https://github.com/s3ntin3l8/mullion-session-manager/commit/8e5f57ad8170f85accbe202ecbca4e33cbfe88f2))
* **windows:** investigate the job-pool test failing when a second outer job misses the freed slot ([6269af5](https://github.com/s3ntin3l8/mullion-session-manager/commit/6269af52aefa6e11042522bb1ee0eb637b5f0b6c))

## [0.3.99](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.98...v0.3.99) (2026-12-27)


### Features

* **hosts:** restore a session after a remote agent host reboots ([109eac7](https://github.com/s3ntin3l8/mullion-session-manager/commit/109eac7825ff9cd87f5ed0c11c4abef889a1219b))
* **macos:** report the keep-awake state in mullion-host status for the tray app ([8d00c97](https://github.com/s3ntin3l8/mullion-session-manager/commit/8d00c97d3e25ec28480ed95d6312ee0770a6353f))


### Bug Fixes

* **browser:** a crashed page leaves the session's agent browser unusable until the target is closed ([6e79a54](https://github.com/s3ntin3l8/mullion-session-manager/commit/6e79a54bb74081d25bd07b45f43eee8335c7d4fb)), refs [#4413](https://github.com/s3ntin3l8/mullion-session-manager/issues/4413)
* **browser:** browser pane screenshots queue without limit when the page is slow ([ba71869](https://github.com/s3ntin3l8/mullion-session-manager/commit/ba718697e3cffec22ebfbb535e88246bfd9c6ed9))
* **browser:** cookie import fails for current Chrome and Firefox profiles ([6d7d6c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/6d7d6c3ef308c14f8c0e55b7879bc72c8ddbe6d2))
* **browser:** copy and cut a selection inside an iframe of the browser pane ([1e532a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e532a2652787cbdb3f1bf852ac04aaa784bd7e5)), refs [#1477](https://github.com/s3ntin3l8/mullion-session-manager/issues/1477)
* **browser:** the browser pane retries a refused attach forever and hides the reason ([4587b8c](https://github.com/s3ntin3l8/mullion-session-manager/commit/4587b8c26566035d819471567bde02f2b07984d7))
* **browser:** the keyboard button still says "Hide keyboard" after the phone has hidden the keyboard ([91d871d](https://github.com/s3ntin3l8/mullion-session-manager/commit/91d871d5d64962af834c48a3cf831419743b9de6))
* **deploy:** a retried self-update can delete the release `current` points to ([affc210](https://github.com/s3ntin3l8/mullion-session-manager/commit/affc210d0fac5faebba2d08ef03f00661d2c4884))
* **deploy:** rerunning the installer after a failed install activates the incomplete release ([7732aec](https://github.com/s3ntin3l8/mullion-session-manager/commit/7732aeccf33790b23e425f9e21c5779a39211ce8))
* **devices:** a graceful restart stops running emulators instead of leaving them to reattach ([9bc21ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/9bc21ae9cb52520d45ca0db2d6fe34c713bdc4b8))
* **devices:** a JSON null on the system image or SDK licence socket crashes the server ([8cc9496](https://github.com/s3ntin3l8/mullion-session-manager/commit/8cc9496187666cfa91c7935b8c942ac42ddf8067)), refs [#4453](https://github.com/s3ntin3l8/mullion-session-manager/issues/4453)
* **devices:** stopping a phone while it connects leaves a scrcpy session that nothing can stop ([9825374](https://github.com/s3ntin3l8/mullion-session-manager/commit/9825374d19819617572f7e92d06e0a8c4dceb738))
* **dock:** drop empty hidden groups from saved workspace layouts ([aaf9595](https://github.com/s3ntin3l8/mullion-session-manager/commit/aaf9595d6f5fcbdc0213268bd93034556d95a59f))
* **files:** a slow or failed file read replaces the open file while the user is typing in it ([4e67cff](https://github.com/s3ntin3l8/mullion-session-manager/commit/4e67cff9b7804408fd40efeab414be1989e99f66))
* **files:** write edited project files and dock.json atomically ([e28890b](https://github.com/s3ntin3l8/mullion-session-manager/commit/e28890b0e8a0e28cc01539fdb52632eb6160ee7e))
* **git:** handle a closed stdin in the git runner ([29beb00](https://github.com/s3ntin3l8/mullion-session-manager/commit/29beb004d223e9a90065291a59d01960b67ad0d2))
* **github:** keep Node's environment proxy working with the HTTP/1.1 outbound dispatcher ([7474087](https://github.com/s3ntin3l8/mullion-session-manager/commit/7474087ffea9d88de8ead289b01e4bb4f1792bfe))
* **github:** pause on GraphQL rate limits answered with HTTP 200 ([afad0fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/afad0fb1eb4a26198f9a6458a9ffd9572a563cf5))
* **github:** the dashboard's GitHub push channel never reconnects after it drops ([78e001f](https://github.com/s3ntin3l8/mullion-session-manager/commit/78e001fb157c78d2cd4f9cbacc65975963bfd5d1))
* **git:** leave origin/HEAD out of the remote branch list ([87ff3f5](https://github.com/s3ntin3l8/mullion-session-manager/commit/87ff3f5038f3359b43ca5a6fb67d0f7fd5507fac))
* **hooks:** a turn end whose message is longer than 64 KiB is never delivered ([b601d2b](https://github.com/s3ntin3l8/mullion-session-manager/commit/b601d2b5444c75e97747f8fd0ff45bae37e6c129))
* **hooks:** agy sessions share one MCP configuration that carries the last session's token ([d1a1429](https://github.com/s3ntin3l8/mullion-session-manager/commit/d1a14297f1f7c4e6c2dab1e384346823935d422a))
* **hooks:** write the user's agent configuration files atomically ([#4708](https://github.com/s3ntin3l8/mullion-session-manager/issues/4708)) ([f62eafe](https://github.com/s3ntin3l8/mullion-session-manager/commit/f62eafefd4774d19b72d9d1f895bcd26fa0a1878))
* **hosts:** enforce the receive window in the channel mux ([b345e87](https://github.com/s3ntin3l8/mullion-session-manager/commit/b345e873e44825ab61042acc92c9c3da09ce9dca))
* **hosts:** refuse a remote opencode session whose model the host does not have ([9004013](https://github.com/s3ntin3l8/mullion-session-manager/commit/900401313c4e817e47cd90d80e0e21595d5786d2))
* **hosts:** terminate sessions on their own host when deleting a host or project ([6a5bd01](https://github.com/s3ntin3l8/mullion-session-manager/commit/6a5bd012c1c0f8e84d3bed743fae873521cd11f8))
* **previews:** a 60-second preview bootstrap token is also accepted as a 24-hour cookie ([2672680](https://github.com/s3ntin3l8/mullion-session-manager/commit/267268010e759272d8377d020fc083a91267e01a)), refs [#4451](https://github.com/s3ntin3l8/mullion-session-manager/issues/4451)
* **projects:** do not reuse a half-finished clone as a project's checkout ([7144182](https://github.com/s3ntin3l8/mullion-session-manager/commit/7144182b9c1b94e1928b543b302b53b5d123e27b))
* **projects:** refuse an agent-rules or dock-config save over a change on disk ([aed1805](https://github.com/s3ntin3l8/mullion-session-manager/commit/aed18057b534c3d7f3b0fb77936e69f6f4983fb0))
* **scaffold:** do not overwrite newer agent credentials with the copy a generation turn started from ([1aab6ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/1aab6ec656dc617fa195b433b79f0a2789d42373))
* **scaffold:** refuse to read or write scaffold files through a symlink that leaves the worktree ([738b566](https://github.com/s3ntin3l8/mullion-session-manager/commit/738b566ef48e4203961fb1e99a859e85e1211f3d))
* **sessions:** keep background limits on a restored or promoted child's replacement ([024c0f5](https://github.com/s3ntin3l8/mullion-session-manager/commit/024c0f574bb693a000ccc0675204261e30e2b5ec))
* **sessions:** keep notifying after a backend or agent restart ([91c60c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/91c60c2badba752b5ce5d3957a9d621aacce98ac)), refs [#4425](https://github.com/s3ntin3l8/mullion-session-manager/issues/4425)
* **sessions:** killing a session while it is still launching leaves its program running unseen ([c5b149f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c5b149f7a8a554d55c0c8c3c1f7baee6ee267a48))
* **sessions:** multi-byte text read through the CLI and MCP tools is corrupted at chunk boundaries ([22a2a03](https://github.com/s3ntin3l8/mullion-session-manager/commit/22a2a035be5b97ac919d3dcd4785ff4c6d58bf77))
* **sessions:** opening a terminal silently relaunches a session whose program has already ended ([20c1b67](https://github.com/s3ntin3l8/mullion-session-manager/commit/20c1b6730ae393cf97c043916ae6e9c92e24b9a0))
* **sessions:** promoting a session to a worktree drops its model and environment variables ([6192c21](https://github.com/s3ntin3l8/mullion-session-manager/commit/6192c21cacfbcffddeaf54c66b056cad7959bcb7))
* **sessions:** reattach a session whose launch directory has been deleted ([#4735](https://github.com/s3ntin3l8/mullion-session-manager/issues/4735)) ([1fe11bb](https://github.com/s3ntin3l8/mullion-session-manager/commit/1fe11bbcc1d57b04fa2cc281f376ba678767635a)), refs [#4434](https://github.com/s3ntin3l8/mullion-session-manager/issues/4434)
* **settings:** gateway-only mode accepts any Host, so DNS rebinding passes the origin check ([a648b34](https://github.com/s3ntin3l8/mullion-session-manager/commit/a648b3469fca3bf9faa8cc7214d3ca996a9a91c8)), refs [#4452](https://github.com/s3ntin3l8/mullion-session-manager/issues/4452)
* **settings:** retry a failed settings load and report a failed save ([1e2ee4e](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e2ee4eca6e46bbd4d553467e3b0d1abebdc8456))
* **storage:** keep the database owner-only and give a new install an encryption key ([b9efe6c](https://github.com/s3ntin3l8/mullion-session-manager/commit/b9efe6c0d35c11e37d4980d6b443c2e8b3d53fd3)), refs [#4454](https://github.com/s3ntin3l8/mullion-session-manager/issues/4454)
* **tasks:** cap the epic text in worker prompts ([#4738](https://github.com/s3ntin3l8/mullion-session-manager/issues/4738)) ([2cb1c62](https://github.com/s3ntin3l8/mullion-session-manager/commit/2cb1c62403c0776be72f853e72f05dcad5659ae5))
* **tasks:** give the next-step decision the checks, comments and suggestions it does not see ([b811a76](https://github.com/s3ntin3l8/mullion-session-manager/commit/b811a76f3701b8b1cc4a9bd62a7f6be8aed62b57))
* **tasks:** one task that throws in a reconcile sweep must not skip every later sweep of the tick ([1566045](https://github.com/s3ntin3l8/mullion-session-manager/commit/1566045e5bdaac50b02077057577cc8832bbe8cb))
* **tasks:** read past the first 100 labelled issues and check runs ([6a17ee2](https://github.com/s3ntin3l8/mullion-session-manager/commit/6a17ee28168db0061f5a857a3e570d6ede21512f))
* **tasks:** recheck a proposal's approval when its task is dispatched ([b3ff511](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3ff511cb1cd853cb46f38e5d47e4e1a7b63f4df))
* **terminal:** Ctrl+K command palette shortcut swallowed by a focused terminal on Linux ([1fe763c](https://github.com/s3ntin3l8/mullion-session-manager/commit/1fe763cef16f66102eb5eee2206e45619897553f))
* **uiux:** stop a second dashboard overwriting a newer workspace layout ([1316d51](https://github.com/s3ntin3l8/mullion-session-manager/commit/1316d51436a7106e131d97774a835f9a83fc6639))
* **windows:** running gh in PowerShell opens "Select an app to open 'gh'" instead of running it ([2a5ce34](https://github.com/s3ntin3l8/mullion-session-manager/commit/2a5ce345e6be3e74f5c7ef3873c5ebbd2adbf19c))
* **worktrees:** finished tasks leave their worktrees behind on agent hosts ([5c35128](https://github.com/s3ntin3l8/mullion-session-manager/commit/5c351287621a61eb8b4282b1ca890f988ad7f0f2))

## [0.3.98](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.97...v0.3.98) (2026-12-27)


### Features

* **tasks:** build the parts of a feature as pull requests into its feature branch ([f9d0c50](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9d0c504fa1a701f3d728b6f71a99a4e57e29f0a)), refs [#4621](https://github.com/s3ntin3l8/mullion-session-manager/issues/4621)
* **tasks:** count the working sessions of a feature build against the worker slots ([20158f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/20158f49fdbe71157506b9ed7db3ccd021dd1c57)), refs [#4629](https://github.com/s3ntin3l8/mullion-session-manager/issues/4629)
* **tasks:** orchestrator prompt, model and finish for a feature build ([2bd162e](https://github.com/s3ntin3l8/mullion-session-manager/commit/2bd162e8224d202df008bdcf3c05fc68b1bc69d6))
* **uiux:** start, follow and answer a feature build on the task board ([ececf1d](https://github.com/s3ntin3l8/mullion-session-manager/commit/ececf1dcd05d6974330fb646afb359271675ef2e))


### Bug Fixes

* **tasks:** show a refreshed branch as waiting and end a task whose rebase leaves nothing ([f120ca9](https://github.com/s3ntin3l8/mullion-session-manager/commit/f120ca9b56e319ca60e134ac6a0e3f06e686dee0))
* **windows:** a resize node-pty queues can throw uncaught in the PTY host master ([82b1d99](https://github.com/s3ntin3l8/mullion-session-manager/commit/82b1d9951cf63aee4afd4f0c0d3bb31a939f9615))

## [0.3.97](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.96...v0.3.97) (2026-12-27)


### Features

* **tasks:** show on the card and in the drawer why a task's pull request is blocked ([#4656](https://github.com/s3ntin3l8/mullion-session-manager/issues/4656)) ([2ecc571](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ecc57199172a0dc24ec99c3f950247bab7b322a))


### Bug Fixes

* **sessions:** a child session never gets more GitHub access than its parent ([45dfde9](https://github.com/s3ntin3l8/mullion-session-manager/commit/45dfde9ac0c6371e878e1476891a841c7f27c652))
* **tasks:** use a written review verdict when the reviewer never reports that it finished ([e245e77](https://github.com/s3ntin3l8/mullion-session-manager/commit/e245e772fa64192f522efecf50fd9b1d9bf819f7))
* **windows:** agy hooks never reach Mullion because the hook command needs a POSIX shell ([bd2fd5a](https://github.com/s3ntin3l8/mullion-session-manager/commit/bd2fd5acd5b5ec9f6be7cc08d89bb854eabaeb47))
* **windows:** investigate exit code 1 instead of 7 in the pty-host first-attach test ([4b9b341](https://github.com/s3ntin3l8/mullion-session-manager/commit/4b9b3416b0173ada046d26f2aaf693520695bbcb))

## [0.3.96](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.95...v0.3.96) (2026-12-27)


### Features

* **tasks:** change the reviewer of a task that a worker has already claimed ([c54f59d](https://github.com/s3ntin3l8/mullion-session-manager/commit/c54f59dbb28250be9d3006a2f3c0097247bb3b43))
* **tasks:** detect a blocked pull request when auto-approve and merge-on-approve are off ([ac74fb0](https://github.com/s3ntin3l8/mullion-session-manager/commit/ac74fb0951bde4fd712f6d64aeb6fab740b6ec2e))
* **tasks:** let a feature build wait for its child sessions and stop for a person ([3b72a2c](https://github.com/s3ntin3l8/mullion-session-manager/commit/3b72a2c61818608c78670afa5daf3ef3fd0b613c))
* **tasks:** offer to resolve the open review threads when a task is approved over its findings ([8ca7e31](https://github.com/s3ntin3l8/mullion-session-manager/commit/8ca7e316cf3b941106a06e16b128fa912641bd61))
* **tasks:** start an epic as one feature build and hold its sub-issues ([f1b880f](https://github.com/s3ntin3l8/mullion-session-manager/commit/f1b880f97230c059db7c762f516de705ee05c2d0))


### Bug Fixes

* **sessions:** tell a parent once, not twice, when a child finishes its turn ([#4638](https://github.com/s3ntin3l8/mullion-session-manager/issues/4638)) ([a09b71e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a09b71ee92c13821b642fe634cb921d1b04e60ac))
* **tasks:** a review after a human push is parked as "came back without a commit" ([314f229](https://github.com/s3ntin3l8/mullion-session-manager/commit/314f2299be016d885a38d115853b034a5b48482a))
* **tasks:** an approval survives a push of new commits by task push or the workflow retry ([b4db7b2](https://github.com/s3ntin3l8/mullion-session-manager/commit/b4db7b2f7ae99b1bd7d73b8e1fd72d69ece5b7ee))
* **tasks:** do not count an auto-rebase attempt that an outage interrupted ([09dbdb5](https://github.com/s3ntin3l8/mullion-session-manager/commit/09dbdb5bc2a7d8a83fd301116335755daacb777c))
* **tasks:** the review after a human push is told to look at an empty range ([d4f0c8f](https://github.com/s3ntin3l8/mullion-session-manager/commit/d4f0c8f6641ff265d3fa3519869018faea9cf593)), refs [#4630](https://github.com/s3ntin3l8/mullion-session-manager/issues/4630)
* **tasks:** wait for a worker still running its tests and push its later commits ([ba4748b](https://github.com/s3ntin3l8/mullion-session-manager/commit/ba4748b227bc665fe3d055cf7c40aa33e8ed4f71))
* **windows:** free unused parent jobs of background sessions and report a refused CPU cap ([9604a72](https://github.com/s3ntin3l8/mullion-session-manager/commit/9604a729cc8dbec4374a1aa4985d98da03efa10a))
* **windows:** limit background sessions that cannot join the parent job after an agent restart ([9a02332](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a023322e8ce8798e6adc337e0e7853e5e95b319))
* **worktrees:** recover when a slow worktree removal leaves a folder that is still in use ([fcc8637](https://github.com/s3ntin3l8/mullion-session-manager/commit/fcc86371df44194437f7b9aca77a8e1f5332616f))

## [0.3.95](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.94...v0.3.95) (2026-12-26)


### Features

* **files:** the checkout picker also works in the Files view ([519b504](https://github.com/s3ntin3l8/mullion-session-manager/commit/519b50497fdeaec94feeffb3c1aed8706f9bb081))
* **git:** a checkout picker in Source Control shows the project on any host ([94499b7](https://github.com/s3ntin3l8/mullion-session-manager/commit/94499b7b26f810884976bd0334e7abcc9ef6c56e))
* **tasks:** hold a review until the reviewer's usage limit resets ([8329235](https://github.com/s3ntin3l8/mullion-session-manager/commit/8329235facfa7f7616c5f157237d9dbd9a707589))
* **tasks:** hold new tasks while a host is overloaded ([beb1b16](https://github.com/s3ntin3l8/mullion-session-manager/commit/beb1b16616f10d277aba9434a5287f2ca27e9a7c))
* **tasks:** show each task's CPU use and share in the slots panel ([e2bfbf1](https://github.com/s3ntin3l8/mullion-session-manager/commit/e2bfbf1c86bc198322d51430eda94d1c3d426615))
* **windows:** limit background sessions together with a job object ([275920b](https://github.com/s3ntin3l8/mullion-session-manager/commit/275920b2d4f14a89123726eda3c77dc0da301b27))


### Bug Fixes

* **files:** a terminal file link on another host opens the primary's copy ([3ffcf6a](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ffcf6ab44f1320fcec024b52ecf237fc06c86f7))
* **files:** one checkout bound two ways does not share the unsaved-edit guard ([db98f13](https://github.com/s3ntin3l8/mullion-session-manager/commit/db98f13f923436e4664bf40e2869c94357e09ab5)), refs [#4607](https://github.com/s3ntin3l8/mullion-session-manager/issues/4607)
* **github:** clone private repos with a contents token, and say why pre-provision skips a host ([#4616](https://github.com/s3ntin3l8/mullion-session-manager/issues/4616)) ([f3a1509](https://github.com/s3ntin3l8/mullion-session-manager/commit/f3a1509460fb82e1e199ad12d881ab2c7d0c58e4))
* **hosts:** detect agent usage limits and clear stale session states on every host ([3ff975a](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ff975abfff468eb60109cb74fec6439325ead7e))
* **tasks:** an over-budget suggestions round can reset the main checkout ([88f4a4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/88f4a4b4c2a00fc71a19d8323549c2f6e9b5a272)), refs [#4593](https://github.com/s3ntin3l8/mullion-session-manager/issues/4593)
* **tasks:** do not let a worker round push over commits a person added to the pull request branch ([979b8c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/979b8c1d7ead17ffeeca1a3390b0190929c8d14e))
* **tasks:** re-run a cancelled CI job after approval too, and offer the re-run button ([867c60c](https://github.com/s3ntin3l8/mullion-session-manager/commit/867c60c4e0c95a0a5d24b7c9320135b4f9a781cf))
* **tasks:** recover a task left in_progress without a session when the server stops mid-dispatch ([cf328b3](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf328b3877ace685441109b4ab02f593ed023b4e))
* **windows:** pass Codex folder paths in a form that survives Git Bash ([#4617](https://github.com/s3ntin3l8/mullion-session-manager/issues/4617)) ([bf41e8d](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf41e8d17acb58794ff48469ec8529bba76d6012))

## [0.3.94](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.93...v0.3.94) (2026-12-26)


### Features

* **git:** git and file routes can work on a project's checkout on a named host ([af05764](https://github.com/s3ntin3l8/mullion-session-manager/commit/af05764165715887cc4017b6e8f78bfa30374cba))
* **hosts:** let background sessions borrow idle CPU above their guaranteed share ([064ba3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/064ba3fff0490d4d13691e59ccbd336f7e3b7e31))
* **sessions:** give each command the current number of test workers ([63d7e5e](https://github.com/s3ntin3l8/mullion-session-manager/commit/63d7e5ecf1e8bc02f7f9ee3cb0e700d856956596))
* **tasks:** let an approved task merge first when the next pull request changes the same files ([d86d564](https://github.com/s3ntin3l8/mullion-session-manager/commit/d86d56458a4684b90817c665dccad717bef22b0a))
* **windows:** show the borrowing setting on Windows hosts that limit background sessions ([cbccc64](https://github.com/s3ntin3l8/mullion-session-manager/commit/cbccc64fa482ef0f7b0df52f2959a1a5971b88c2))


### Bug Fixes

* **git:** a pull that is cut off leaves a half-updated checkout and blocks every later pull ([05d9058](https://github.com/s3ntin3l8/mullion-session-manager/commit/05d9058057d1e33cc3b1f84fc7d4dd8c8b8418c3))
* **hosts:** do not fail a safe host update while the agent is still installing ([18cb639](https://github.com/s3ntin3l8/mullion-session-manager/commit/18cb6397e72f50ada5afd032a12fc94bc06ca580))
* **hosts:** give a slow host more time to install an update and show that it is still working ([0732756](https://github.com/s3ntin3l8/mullion-session-manager/commit/073275601177e3f25c6846839f2e974a554fe5cb))
* **hosts:** show real CPU usage, and do not count the whole server's load inside a container ([9f6d87b](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f6d87b4d21377c0a457de1b661e005924cde13d))
* **sessions:** a session whose stop failed keeps running on its host, unseen ([b972b38](https://github.com/s3ntin3l8/mullion-session-manager/commit/b972b385190719a90959fbf910c243802f8d4f0a))
* **tasks:** a commit made off the task's branch is not pushed, and the old commit is reviewed again ([12a1582](https://github.com/s3ntin3l8/mullion-session-manager/commit/12a158231a48bc0762840be13e0d353387315fc8))
* **tasks:** a follow-up round starts in a broken worktree and works on the main checkout ([c270e81](https://github.com/s3ntin3l8/mullion-session-manager/commit/c270e811e46a9d096cc6882d08fc8ded3aa89326))
* **tasks:** a merge can break main when another merge changed the same files after the checks ran ([ac10f45](https://github.com/s3ntin3l8/mullion-session-manager/commit/ac10f455e54e9e705be73878984e334c260ecb6d))
* **tasks:** a queued resume can start on a file that an unblocked task is changing ([1eb9458](https://github.com/s3ntin3l8/mullion-session-manager/commit/1eb9458a7de8d88750f4679b2bcbd8ca98ecec63))
* **tasks:** a queued task waiting for a blocker holds its files against other tasks ([9594452](https://github.com/s3ntin3l8/mullion-session-manager/commit/9594452171289d768606ff60fb2492cb8225e44b)), refs [#4374](https://github.com/s3ntin3l8/mullion-session-manager/issues/4374)
* **tasks:** a round that ends without a new commit is reviewed again instead of asking a human ([abe9b87](https://github.com/s3ntin3l8/mullion-session-manager/commit/abe9b874317bd89e1c791f0b1eb1b6efac197fbc))
* **tasks:** a task's time budget runs on while its host is asleep or unreachable ([97ec2ed](https://github.com/s3ntin3l8/mullion-session-manager/commit/97ec2edf744226059e037cc394104990b40fbaa8))
* **tasks:** a worker must not install dependencies while Mullion's setup recipe is still running ([f1a4d44](https://github.com/s3ntin3l8/mullion-session-manager/commit/f1a4d440e930cc639a0b319dad7ec2564972e5b7))
* **tasks:** an approved task that only waits for running checks is shown as a failed merge ([3f7e2ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/3f7e2ea839772a76b5f08d124745eb3ec3676749))
* **tasks:** auto-approve can merge commits pushed while the review was running ([caddda9](https://github.com/s3ntin3l8/mullion-session-manager/commit/caddda9b610c87c4251ce04ccd22b36b0774b7f7))
* **tasks:** the fix for a broken main is held by tasks that wait for it ([82ba65d](https://github.com/s3ntin3l8/mullion-session-manager/commit/82ba65d2ca977d44ded81f5c1769ae849e773e60))
* **tasks:** the host load setting does not mention the 0.95 cap for CPU-usage hosts ([ae6b8ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/ae6b8ea8abe4b01d349405e4ae3bf8b31dc01988))
* **tasks:** the salvage commit of a failed task can land on the main checkout ([12310a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/12310a0123826f8e6ba28a32a03bb3c533c0ce8d)), refs [#4578](https://github.com/s3ntin3l8/mullion-session-manager/issues/4578)
* **worktrees:** do not delete a dirty task worktree when git status fails or times out ([f78fb4f](https://github.com/s3ntin3l8/mullion-session-manager/commit/f78fb4fa8800b86a3fd5a6feaa4c9a73eea0f4f0))

## [0.3.93](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.92...v0.3.93) (2026-12-25)


### Features

* **hosts:** add a resource manager that decides each background session's share ([7e481c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e481c24b52f94dfe38ea99697a5a59837a96623))
* **hosts:** measure how much CPU each background session and the rest of the host use ([917948c](https://github.com/s3ntin3l8/mullion-session-manager/commit/917948c48f01e13dca2e462a4caf08ccd2155c49))
* **hosts:** update an agent host safely while tasks are running on it ([1ded30f](https://github.com/s3ntin3l8/mullion-session-manager/commit/1ded30f674a09df6426c58092d564d4cc5ed150e))
* **storage:** renumber migrations with db:rebase and check the journal in lint ([cfca4a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/cfca4a35e296f26166e31481bf28954604f019b8))
* **tasks:** a small change to a file does not hold other tasks for overlap ([b473ff3](https://github.com/s3ntin3l8/mullion-session-manager/commit/b473ff379f1b59e2bc97214af77222642906422b)), refs [#4529](https://github.com/s3ntin3l8/mullion-session-manager/issues/4529)
* **tasks:** decide a reviewing task's next step in one function, logged next to the current flow ([b53395a](https://github.com/s3ntin3l8/mullion-session-manager/commit/b53395a17911eacd23fd7879799cd0b86f458f42))
* **tasks:** queue a manually claimed task until its file overlap clears ([4eeabe4](https://github.com/s3ntin3l8/mullion-session-manager/commit/4eeabe472ef46ef3295ced219d56bdfe2f89c6a0))


### Bug Fixes

* **github:** request contents read for the checks-read token so private repositories answer in full ([c346ed3](https://github.com/s3ntin3l8/mullion-session-manager/commit/c346ed374a92231c94e13b6054ec49e5ff6e23c8))
* **hosts:** keep a healthy agent channel open across its own credential renewals ([daa6df9](https://github.com/s3ntin3l8/mullion-session-manager/commit/daa6df9d3863b2a5de0dd12ae291a71a1aa8cd92)), refs [#4406](https://github.com/s3ntin3l8/mullion-session-manager/issues/4406)
* **hosts:** show why a host's update failed in Settings → Hosts ([a31c25e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a31c25e5b32b4224740c8f8c3a82f649a3b0e953))
* **sessions:** keep active sessions' files out of the orphan sweeps ([d0aeaef](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0aeaef08c1d05a7aac895fb0656bb8776704f68))
* **tasks:** a worktree behind its pull request can get the unread head marked as reviewed ([fd9fd92](https://github.com/s3ntin3l8/mullion-session-manager/commit/fd9fd92679399c32026defd2257e768c0491494e)), refs [#4468](https://github.com/s3ntin3l8/mullion-session-manager/issues/4468)
* **tasks:** give a task its conflict budget back after a conflict round that made progress ([c750a3c](https://github.com/s3ntin3l8/mullion-session-manager/commit/c750a3cae14e4898a4feb60c5b2bda585e4c47a5))
* **tasks:** hide and clean up a task's replaced sessions when they have already exited ([cf60a82](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf60a82b7393b727090e87ff136baa60daf0dde3)), refs [#4402](https://github.com/s3ntin3l8/mullion-session-manager/issues/4402)
* **tasks:** merge an approved workflow change when main changed the same file, and say why a merge is blocked ([3e5f7f6](https://github.com/s3ntin3l8/mullion-session-manager/commit/3e5f7f668fc286ec4b3dda87d7135865ea6128e7))

## [0.3.92](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.91...v0.3.92) (2026-12-25)


### Features

* **projects:** one Git pull that updates a project's checkouts on all hosts ([dfb0335](https://github.com/s3ntin3l8/mullion-session-manager/commit/dfb0335e3fe920e42035db301fca3d1d04ab0e8d))
* **tasks:** group the cards inside Reviewing, Ready and Done by what they wait for ([a56ad8b](https://github.com/s3ntin3l8/mullion-session-manager/commit/a56ad8bc91da700dfbfb84e04c3d6bc05dc639d0))
* **tasks:** warn in the issue linter when a spec has more than 10 scope items ([9285f2f](https://github.com/s3ntin3l8/mullion-session-manager/commit/9285f2f02e55d25ab5dce756f8d152902ee282e7))


### Bug Fixes

* **deploy:** investigate shutdown cutting off a response that is ended but not flushed ([c864793](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8647936c5be97ce96c7a92a12bb173346809b11))
* **github:** name the App permission that is really missing when GitHub refuses a token ([e904fbc](https://github.com/s3ntin3l8/mullion-session-manager/commit/e904fbcca5ea1da4559b94d0460968e201bbbd8f))
* **git:** show how far a detached checkout is behind the default branch ([#4521](https://github.com/s3ntin3l8/mullion-session-manager/issues/4521)) ([4a2fa97](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a2fa9724bfeff1ea56dc3df08adfe976a1b692d))
* **tasks:** limit the retries when a worker cannot be restarted for new comments ([#4502](https://github.com/s3ntin3l8/mullion-session-manager/issues/4502)) ([eb07d3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/eb07d3a81df1ac9e3e86c84569d6cd96118a6200))
* **tasks:** settle a done task's own PR when another PR landed its work ([680194f](https://github.com/s3ntin3l8/mullion-session-manager/commit/680194fc173262290c6378c5672cb6d649c73654))

## [0.3.91](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.90...v0.3.91) (2026-12-25)


### Features

* **mobile:** copy an agent's earlier messages from the terminal copy sheet ([57cd581](https://github.com/s3ntin3l8/mullion-session-manager/commit/57cd581be2029fcf775bf58811157b138d378765))
* **settings:** merge the per-round models into Settings → Models ([98627dc](https://github.com/s3ntin3l8/mullion-session-manager/commit/98627dcd0595b8a4ec1a94021fd3380d16f8ac41)), refs [#4481](https://github.com/s3ntin3l8/mullion-session-manager/issues/4481)
* **tasks:** a Do next action, and one queue order for the board and Task Master ([40902ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/40902ec52637e6e15755c45b3aa7d653a2cdada7))
* **tasks:** compact Tasks board toolbar on foldables and tablets ([4d2b951](https://github.com/s3ntin3l8/mullion-session-manager/commit/4d2b9518a8dd0ede952cd18274b30090eaefe40f))
* **tasks:** drop a card between two others, and hold a card to select it ([f047588](https://github.com/s3ntin3l8/mullion-session-manager/commit/f0475885c74721c03b51cf136f79e85cc317bf02))
* **tasks:** factory stats page with throughput, waiting time and tokens per merged task ([a03263b](https://github.com/s3ntin3l8/mullion-session-manager/commit/a03263bd9534d932b119e3e0f2b47bfcf0093bac))
* **tasks:** fit task card details into three lines on narrow lanes ([81613b7](https://github.com/s3ntin3l8/mullion-session-manager/commit/81613b7a8a62dfc3831af347b0bfabc337f50bc8))
* **tasks:** plan a brief with an agent session from the New task form ([45a899b](https://github.com/s3ntin3l8/mullion-session-manager/commit/45a899b21eb602c08a47b699a77d21877857d065))
* **tasks:** project priority, Do next for an epic, and undo on the board ([#4507](https://github.com/s3ntin3l8/mullion-session-manager/issues/4507)) ([d9567d3](https://github.com/s3ntin3l8/mullion-session-manager/commit/d9567d39f0f1b0e42c344cdd34e3256d4832e29b))
* **tasks:** show each task's rounds on the card and in the task detail ([5204d73](https://github.com/s3ntin3l8/mullion-session-manager/commit/5204d73a657837142f198fc7beae4cef09301cd1))
* **tasks:** show host status instead of the session picker on the phone's Tasks tab ([6da5108](https://github.com/s3ntin3l8/mullion-session-manager/commit/6da5108b92cd299715f767de72469bd7abb95ad7))
* **tasks:** sort the board by issue number or time in status ([#4479](https://github.com/s3ntin3l8/mullion-session-manager/issues/4479)) ([2ac260c](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ac260cf5f4dc22c345e2caec5620fb6daf8a87b))


### Bug Fixes

* **deploy:** server shutdown waits out keep-alive for a response still being sent ([58f11ff](https://github.com/s3ntin3l8/mullion-session-manager/commit/58f11ffffe3165ec01e5da6cdd11ba97e0ec2a58))
* **devices:** read process lists over 1 MB when starting the iOS companion ([d3e2935](https://github.com/s3ntin3l8/mullion-session-manager/commit/d3e293524e37abe601af8bfdbc975257c7b30a4e))
* **storage:** keep child rows through table rebuilds and copy the database before migrating ([76bab53](https://github.com/s3ntin3l8/mullion-session-manager/commit/76bab532b2c17e207e7a13a619a575d44f5916d6))
* **tasks:** a long file path in a task card's wait reason overflows the card ([bf7e049](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf7e04900781597afa9dc61ed07615d59595a68e))
* **tasks:** a task worker cannot commit when the host signs commits with a locked key ([d5b3591](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5b3591ed902708e5916979631879b7c1a23b09e))
* **terminal:** do not crash on a resize against an already-closed pty ([#4472](https://github.com/s3ntin3l8/mullion-session-manager/issues/4472)) ([a00aded](https://github.com/s3ntin3l8/mullion-session-manager/commit/a00aded5cdad640b8479ccd84e3dd50853a728c5))
* **terminal:** investigate the closed-pty resize test timing out on CI ([24276d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/24276d58c7d1182fd484c47af554764d7abf91bd))

## [0.3.90](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.89...v0.3.90) (2026-12-24)


### Features

* **tasks:** auto-approve follow-ups filed by workers on remote hosts ([9cd6292](https://github.com/s3ntin3l8/mullion-session-manager/commit/9cd62923b80fb73d7f014d6140b826db3d3ad092))


### Bug Fixes

* **tasks:** continue an opencode worker whose failure is flagged transient ([3b3d549](https://github.com/s3ntin3l8/mullion-session-manager/commit/3b3d5495ac2382fd67863c3b2439ee7dc042f295))
* **tasks:** push a finished auto-rebase that missed its window ([8c7e561](https://github.com/s3ntin3l8/mullion-session-manager/commit/8c7e56174994ec7b8f5c87c594d6198a54e30ab4))
* **windows:** stop sessions reliably and report a stop that failed ([5fd2f7f](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fd2f7ffa6e4f04dadcf5df57f33d3c4a8c6abe8))

## [0.3.89](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.88...v0.3.89) (2026-12-24)


### Bug Fixes

* **previews:** handle socket errors on preview WebSockets ([#4465](https://github.com/s3ntin3l8/mullion-session-manager/issues/4465)) ([c06be95](https://github.com/s3ntin3l8/mullion-session-manager/commit/c06be95e79c2c1f8058a873649ae34813255f808))

## [0.3.88](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.87...v0.3.88) (2026-12-24)


### Features

* **tasks:** group the board filters into collapsible sections shared by the menu and facets panel ([4f81d34](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f81d341394d616a1bc56caf7cd337a378b52b38))
* **tasks:** let shared files such as docs overlap between running tasks ([05bdb55](https://github.com/s3ntin3l8/mullion-session-manager/commit/05bdb5539469cd8176a69c6c9459d203b9f57980))
* **tasks:** pace auto-claim from host load and provider limits instead of a manual pause ([ff548cf](https://github.com/s3ntin3l8/mullion-session-manager/commit/ff548cfaee44415e2c718e7e07e873a7515c4184))
* **tasks:** save board filter combinations as named views ([bc59b12](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc59b12633d310606edad9dd23ca062638b58d01))
* **tasks:** show on the card why auto-approve is holding an approved task ([81b7fd8](https://github.com/s3ntin3l8/mullion-session-manager/commit/81b7fd8192d2cd231166ea8819ff30ddbc70c167))
* **windows:** stop a session through a per-session job object ([d808c36](https://github.com/s3ntin3l8/mullion-session-manager/commit/d808c36597e0fdf4ce88ec546879b0594f385743))


### Bug Fixes

* **files:** keep unsaved file edits across workspace switch, close and reload ([0b0534c](https://github.com/s3ntin3l8/mullion-session-manager/commit/0b0534c5d9222d4498341e64715f22ccef00e5ff))
* **hosts:** replay a Claude Code turn end lost across an agent restart ([7b8572a](https://github.com/s3ntin3l8/mullion-session-manager/commit/7b8572a7e3bd3bf812d1840b055ba58a29290051))
* **macos:** agent self-update refuses a Mac whose Mullion Server.app is still in the old layout ([f9bf09e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9bf09e5c6735eafe00aeb41044f721b02d6b83e))
* **mobile:** back from a PR or issue returns to the Tasks screen it was opened from ([2c9a08b](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c9a08b741cb0e7c5550415aa8a89a348cf79473))
* **mobile:** the terminal copy sheet is blank for a fullscreen agent ([2779b15](https://github.com/s3ntin3l8/mullion-session-manager/commit/2779b15df315f425ea58605627a6e3c64eb5e8c6))
* **settings:** a settings change does not reach dashboards that are already open ([b608017](https://github.com/s3ntin3l8/mullion-session-manager/commit/b6080175304e5891f6e86da28e0c04cabc37ffc0))
* **settings:** decide request protection from the matched route ([#4467](https://github.com/s3ntin3l8/mullion-session-manager/issues/4467)) ([5493f58](https://github.com/s3ntin3l8/mullion-session-manager/commit/5493f58ca811ce1cd254d97c7d5668ed0bf60d92))
* **tasks:** an opencode worker with an unclassified error is not continued after a lost connection ([0b781f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/0b781f03510612edf62c97dbefdfb28fd7d470e6))
* **tasks:** approving a task must not force-push a worktree that is only behind its pull request ([ac738ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/ac738ecb821c7adea62351d8905aff650850e068))
* **tasks:** check a rebased branch against the current base before it is pushed or handed off ([d2a3999](https://github.com/s3ntin3l8/mullion-session-manager/commit/d2a39996f5fd539d5eb7cad87144cfd0df358ed4))
* **tasks:** continue a worker that lost its connection to the model instead of failing the task ([1bc9c61](https://github.com/s3ntin3l8/mullion-session-manager/commit/1bc9c61010e56484c4c7499ba16fa202d7ec32a7))
* **tasks:** replay a local Claude Code turn end lost across a server restart ([e6a81c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6a81c2bc364f8e44a1c5d7d2613884407fd6466)), refs [#4373](https://github.com/s3ntin3l8/mullion-session-manager/issues/4373)

## [0.3.87](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.86...v0.3.87) (2026-12-24)


### Bug Fixes

* **git:** give the branch rebase's worktree add the slow-host limit ([b6ee661](https://github.com/s3ntin3l8/mullion-session-manager/commit/b6ee661097116129fe064a68cc6467352ef84b01))
* **hosts:** give slow remote operations enough time and stop calling a slow host unreachable ([a99bfc5](https://github.com/s3ntin3l8/mullion-session-manager/commit/a99bfc53ae75902ed4e2d5e4baf50c27aae88b09))
* **hosts:** remove the duplicate clear-orphan limit that stops main compiling ([#4377](https://github.com/s3ntin3l8/mullion-session-manager/issues/4377)) ([2d7aea6](https://github.com/s3ntin3l8/mullion-session-manager/commit/2d7aea68cc16c87872e9a5e5b7891437cd91e5bf))
* **sessions:** session titles revert to the launch name after a restart or promote ([2d05adc](https://github.com/s3ntin3l8/mullion-session-manager/commit/2d05adcc3882083ae9f817be8bfc0d156a997163))
* **tasks:** a slow worktree create holds up the dispatch of every other queued task ([af44990](https://github.com/s3ntin3l8/mullion-session-manager/commit/af44990225451843c1a4837e28c9d87a86b9e726))
* **tasks:** a superseded task still shows "PR open — needs merge" ([9b7a6d6](https://github.com/s3ntin3l8/mullion-session-manager/commit/9b7a6d61669b9340db5a6f2a4c6a8cd7b85589d6)), refs [#4337](https://github.com/s3ntin3l8/mullion-session-manager/issues/4337)
* **tasks:** close the issue of a task that ends as superseded ([4a6701c](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a6701c1c8f85e0db8da6f6840e2fcca97717b14))
* **tasks:** keep a slow host's terminate from delaying other hosts' reconcile work ([5fb9035](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fb9035b620d96cc9b931fec39eb648c8cd2f8d4))
* **tasks:** send review findings to the worker again when its restart failed ([87b957a](https://github.com/s3ntin3l8/mullion-session-manager/commit/87b957ae0cfc7561031aa1f1c9e5a7c09b9335d6))
* **worktrees:** allow a slow host enough time to create a worktree and report a timeout as one ([5ef3f84](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ef3f84258e4a6d6413ed81b326d3511b511a9f0))
* **worktrees:** give a remote orphan-worktree clear more than the default 5 s ([15055b1](https://github.com/s3ntin3l8/mullion-session-manager/commit/15055b1f0d2995e19437d2c8b38bb12ee887b670))

## [0.3.86](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.85...v0.3.86) (2026-12-24)


### Features

* **github:** reserve GitHub API requests for task work and report the limit ([94b85eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/94b85eb1622b67677237446e2d78df74f0efa8fb))
* **github:** show one dashboard warning while GitHub is unreachable ([8b22648](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b22648d45877cbe24f922239fd65559f64dc606))
* **hosts:** set each host's background CPU and memory share in Settings ([a599083](https://github.com/s3ntin3l8/mullion-session-manager/commit/a59908367138e036786c3e5986fa28670a8d80a3))
* **tasks:** auto-approve a lint-clean follow-up issue a task worker filed ([b92b3a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/b92b3a29af2c929fe159f67851df62a0e28d531f))
* **tasks:** count running fresh workers toward the review limit ([67f0129](https://github.com/s3ntin3l8/mullion-session-manager/commit/67f0129700f17aba9c044c1250ced07288b2b2ff))
* **tasks:** file collected review nits as one low-priority sweep issue per project ([15169a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/15169a82db3be481696a4dd1d74e12737db0fdb2))
* **tasks:** hold a ready task whose issue names files an in-flight task is changing ([7faf9cd](https://github.com/s3ntin3l8/mullion-session-manager/commit/7faf9cd96611d79fdf8fb803ab4f1ce7d965abcc))
* **tasks:** lint an issue against the Task Master authoring rules ([c1b7018](https://github.com/s3ntin3l8/mullion-session-manager/commit/c1b70189e4b1b571a71a5d6a9f49b9781ad16118))
* **tasks:** narrow each board filter's options to the tasks matching the other filters ([541edf9](https://github.com/s3ntin3l8/mullion-session-manager/commit/541edf9cf51da7cd883ad8994998f248377dd09d))
* **tasks:** offer to queue a blocked task's prerequisites when claiming it ([f5e019b](https://github.com/s3ntin3l8/mullion-session-manager/commit/f5e019b27305e250fe1fd94d6569401730d96ee0))
* **tasks:** read a remote-host worktree's changed files for the file-overlap hold ([6293000](https://github.com/s3ntin3l8/mullion-session-manager/commit/6293000cd1f031e040df42265b65b931cd5bd7ec))
* **tasks:** record token usage per task session and round ([a07c8a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/a07c8a2a2e40c00269cae54fe97cde34cca05409))
* **tasks:** select several tasks on the board and act on them together ([7071339](https://github.com/s3ntin3l8/mullion-session-manager/commit/70713394c145227deaa7f12295562a4f3b2ce57c))
* **tasks:** show task search on the board toolbar and in the Tasks sidebar ([bc304d6](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc304d6e90d6a47692242fb8ad8b0bff2622528b))
* **tasks:** skip the suggestions round when every suggestion is docs or a nit, and collect them ([217c2e0](https://github.com/s3ntin3l8/mullion-session-manager/commit/217c2e09b5eafc3358e14921ddfa9c8e02c4f2f3))


### Bug Fixes

* **github:** pause only the credential that hit its GitHub rate limit ([17ab498](https://github.com/s3ntin3l8/mullion-session-manager/commit/17ab498037c072fe854dbbe250528c945a764b0d))
* **github:** raise the webhook rate limit so bursts of deliveries are not refused ([8fd58bf](https://github.com/s3ntin3l8/mullion-session-manager/commit/8fd58bfe8a78999dd8da4a25fe5ad0145cf90721))
* **sessions:** child-finish wake test fails between 23:00 and 00:00 UTC ([ce2e0c8](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce2e0c864f4de359f45302ca284dda916a2e5a26))
* **sessions:** close a session's open subagents as interrupted when its turn ends on a stop_failure ([c247475](https://github.com/s3ntin3l8/mullion-session-manager/commit/c24747560a52b2ec2e28ebf5e8e35d6e8f2ffc1a))
* **sessions:** report a child running a long tool call as working, not needs_input from silence ([9cfcd15](https://github.com/s3ntin3l8/mullion-session-manager/commit/9cfcd1515a7473417e719809528faeb1246a95fe))
* **tasks:** auto-approve cannot read check runs on a private repository ([16f648d](https://github.com/s3ntin3l8/mullion-session-manager/commit/16f648d025f400d648e82cf327af67c78ae413af)), refs [#4281](https://github.com/s3ntin3l8/mullion-session-manager/issues/4281)
* **tasks:** leave base-branch commits out of the head-diverged card's local-only list ([9cd0d21](https://github.com/s3ntin3l8/mullion-session-manager/commit/9cd0d21d0600c8071f5c1c456ec7e2334dfb48b7))
* **tasks:** log why the merge sweep holds a pull request as blocked with no known cause ([4cd5ffa](https://github.com/s3ntin3l8/mullion-session-manager/commit/4cd5ffaa39cccf91f8c58ee12f3f46d7c630a082))
* **tasks:** re-run a cancelled CI job instead of returning the worker ([26bd3d6](https://github.com/s3ntin3l8/mullion-session-manager/commit/26bd3d6193528f49de9d263715585246aac3b9f0))
* **tasks:** waiting on CI must not lengthen the auto-approve retry delay ([49be30d](https://github.com/s3ntin3l8/mullion-session-manager/commit/49be30d674cc0a1927bb2f0e5304282d61032598))
* **windows:** report real CPU load so placement does not treat a busy host as idle ([e94c60f](https://github.com/s3ntin3l8/mullion-session-manager/commit/e94c60fd95a7bcb79baef13cd56fb6d1d7175ede))
* **worktrees:** a failed worktree add on Windows leaves a branch that blocks the task for good ([#4277](https://github.com/s3ntin3l8/mullion-session-manager/issues/4277)) ([68cb8d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/68cb8d7bef04cba4f5c04d0930e9daefd8009a81))

## [0.3.85](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.84...v0.3.85) (2026-12-23)


### Features

* **tasks:** pick the worker model per round type ([b36dfae](https://github.com/s3ntin3l8/mullion-session-manager/commit/b36dfaecdde2f1af969ca0ed79e1855f7068c6cf))
* **tasks:** show used worker slots and host load on the Tasks board ([9365d40](https://github.com/s3ntin3l8/mullion-session-manager/commit/9365d4078296ffac9ebcffd9ae3ec78802a19aa2))


### Bug Fixes

* **github:** poll each repository at its own pace and with conditional requests ([a2bc5c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2bc5c1b460cf4d8b2783cb0ec6e75947d817d0d))
* **projects:** correct the "Also lives on" hint about hosts without a path ([682b347](https://github.com/s3ntin3l8/mullion-session-manager/commit/682b347f767b5e75663c98a015b2d9de306982b7))

## [0.3.84](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.83...v0.3.84) (2026-12-23)


### Features

* **github:** count GitHub API requests by caller and route ([7e31114](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e311141ee4e087d89c542c3b59be7c6e01fea0d))
* **hooks:** launch Task Master workers and reviewers with a lean context ([b703759](https://github.com/s3ntin3l8/mullion-session-manager/commit/b7037599cf667418332923528e87b848b015f635))
* **projects:** choose which hosts a project may run on ([39b00ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/39b00ea174b64c05aa251fd5c5271b1fb73628ad)), refs [#4209](https://github.com/s3ntin3l8/mullion-session-manager/issues/4209)
* **sessions:** filter list_child_sessions and return a compact view by default ([99e6f8c](https://github.com/s3ntin3l8/mullion-session-manager/commit/99e6f8c05ef28f43e69cc2e1299bab095b90bb56))
* **sessions:** report a rate-limited session as rate_limited with its reset time ([384d0ba](https://github.com/s3ntin3l8/mullion-session-manager/commit/384d0bab2a1cbab0d4c9d837a5e70bc4a2223b12))
* **sessions:** share one CPU and memory limit across all background sessions on a host ([faf8079](https://github.com/s3ntin3l8/mullion-session-manager/commit/faf8079b91fc29c17d2eba621addf79856bb4086))
* **sessions:** warn in spawn_child_session when live children share a nearly used provider quota ([#4231](https://github.com/s3ntin3l8/mullion-session-manager/issues/4231)) ([0cf1df2](https://github.com/s3ntin3l8/mullion-session-manager/commit/0cf1df289e62c12a404c10385e2d4de95ff34d69))
* **tasks:** claim and unclaim tasks by dragging them on the board ([07d9163](https://github.com/s3ntin3l8/mullion-session-manager/commit/07d91632ac8db27edbeec48dbd6fbde76062c949))
* **tasks:** claim ready tasks by priority and by how many tasks they unblock ([ba3757c](https://github.com/s3ntin3l8/mullion-session-manager/commit/ba3757cfd8f700e36a37776377f27e058ebfb6c3))
* **tasks:** count a review suggestion tagged as a defect as a warning ([2cf316d](https://github.com/s3ntin3l8/mullion-session-manager/commit/2cf316d5632d843771f97d71bb775a7c16083fc6))
* **tasks:** filter the board by startable, waiting reason, type, area and unblocking tasks ([8879821](https://github.com/s3ntin3l8/mullion-session-manager/commit/88798210e9a606f53d172d1f56d24432cdc92230))
* **tasks:** limit how many tasks are in review before new ones start ([61f4165](https://github.com/s3ntin3l8/mullion-session-manager/commit/61f416591e602d40c9e52a33c50ff790f9e98825))
* **tasks:** set auto-claim and a task limit per project ([832bd7f](https://github.com/s3ntin3l8/mullion-session-manager/commit/832bd7f13cd337146ec625d0d74c507cc30d4212))
* **tasks:** start the task review while CI is still running ([640b14c](https://github.com/s3ntin3l8/mullion-session-manager/commit/640b14c2862cf35f87367799d682164e5855fbf5))


### Bug Fixes

* **github:** replace the GitHub connection pool after repeated network failures ([f598322](https://github.com/s3ntin3l8/mullion-session-manager/commit/f59832286423b9ee26a435fd9ee618590d4f5273))
* **hosts:** show why an agent update is unavailable in the host row ([4be3c3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/4be3c3f9c123dcf8e2ab5ca70c241f869c1ec2f8))
* **sessions:** don't end a default wait_for_session on a hook-covered child's silence watchdog ([e7e5738](https://github.com/s3ntin3l8/mullion-session-manager/commit/e7e57388c12f47771fb05ef1d775a30a162c9601))
* **sessions:** keep a stop_failure's api_error through idle_prompt and tell the parent ([7ccc302](https://github.com/s3ntin3l8/mullion-session-manager/commit/7ccc3029fad956e08d103a3d6586651ba1310888))
* **sessions:** reconcile cross-host handoffs after disconnects ([b702d49](https://github.com/s3ntin3l8/mullion-session-manager/commit/b702d4976e7edb22c2071cd01be35a7f1ba9ef2d))
* **sessions:** run child sessions with the Task Master worker CPU limits ([ab43894](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab43894b92b617955df1d711d4c9b6cd9b8a5981))
* **tasks:** cancel, not fail, a task whose issue is closed or loses its label ([3ef0815](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ef08152be1b0a6ca1133820ede489210639fcbb))
* **windows:** read the initial prompt from a file so Git Bash does not truncate it ([#4273](https://github.com/s3ntin3l8/mullion-session-manager/issues/4273)) ([2148ab8](https://github.com/s3ntin3l8/mullion-session-manager/commit/2148ab8a57e7898138d1a5192fe78f9801f1f554))
* **windows:** run the setup recipe in Git Bash and log a shell that cannot start ([#4264](https://github.com/s3ntin3l8/mullion-session-manager/issues/4264)) ([a284dfa](https://github.com/s3ntin3l8/mullion-session-manager/commit/a284dfa7092f83dd569b1fa552a865f9da6b758b))

## [0.3.83](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.82...v0.3.83) (2026-12-23)


### Features

* **hooks:** pass the shared MCP server list to opencode, agy and mcode ([bb4f1c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/bb4f1c72c2259ce3af0c9791ca33990ab38bf3a5))
* **sessions:** continue a session on another host ([63a2b30](https://github.com/s3ntin3l8/mullion-session-manager/commit/63a2b30a58bcb70e4ba4d6585aa76f105de7281f))
* **sessions:** opt-in --no-chrome for Claude Code sessions ([5205de9](https://github.com/s3ntin3l8/mullion-session-manager/commit/5205de9cf3be4b8f9f2bc97cb67b981c1ff6f7ec))
* **tasks:** board position is the queue position, drag reorders the queue ([32afaa9](https://github.com/s3ntin3l8/mullion-session-manager/commit/32afaa95663fc9560a70f38e4a8c18fc5fb815c2))
* **tasks:** resume a rate-limit-parked task after its reset while auto-claim is paused ([cbbaf3d](https://github.com/s3ntin3l8/mullion-session-manager/commit/cbbaf3d2a29729ec582898634a51dcdc6acc6cff))
* **tasks:** workers write follow-up issues the way the taskmaster-issues skill describes ([777a473](https://github.com/s3ntin3l8/mullion-session-manager/commit/777a473050f9afefc305c3b2e04191edda658d14))
* **uiux:** choose the host in the "Continue in…" dialog ([2c1a886](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c1a886308a7c11c71746dbb01ea0614dee02a2f))
* **uiux:** manage shared MCP servers in Settings ([ab1711c](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab1711cbdfba32c33a6a793e82d12ed132db7b0c))


### Bug Fixes

* **deploy:** give the server CPU and IO priority over sessions and a memory limit ([47e3f06](https://github.com/s3ntin3l8/mullion-session-manager/commit/47e3f068d0d3eb54ed00e085a3749b7cfb69f696))
* **github:** use HTTP/1.1 for outbound requests so one stalled connection cannot block all of them ([e261b60](https://github.com/s3ntin3l8/mullion-session-manager/commit/e261b608edb4210908d5d77c3119e7966f9b3a63))
* **sessions:** investigate and fix theme propagation to spawned child sessions ([6d1c6c9](https://github.com/s3ntin3l8/mullion-session-manager/commit/6d1c6c997bcdb1e08e7617a1c7c5b5e657df3a2c))
* **tasks:** derive a task's worktree path with the host's own path rules ([#4208](https://github.com/s3ntin3l8/mullion-session-manager/issues/4208)) ([ab9f373](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab9f37318015085b50153c1dca675b9cd4a2d57d))
* **tasks:** task board drag and drop does not work ([28ca8e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/28ca8e7ab5d54cfbe554ff0fdaf84c747cd0e87f))
* **uiux:** explain how the global and per-host task limits combine ([#4191](https://github.com/s3ntin3l8/mullion-session-manager/issues/4191)) ([aed3042](https://github.com/s3ntin3l8/mullion-session-manager/commit/aed3042ccf5fad406058a196ea6b5e0888349a69))

## [0.3.82](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.81...v0.3.82) (2026-12-22)


### Features

* **github:** let an ordinary session watch its pull request ([fffec48](https://github.com/s3ntin3l8/mullion-session-manager/commit/fffec484fe9e57ed9a336d84cec7f66f1c361d45))
* **hooks:** configure extra MCP servers once for Claude Code and Codex sessions ([6d03df3](https://github.com/s3ntin3l8/mullion-session-manager/commit/6d03df390c5e0a9ca2f1829f4f594bf5ac4f6e90))
* **sessions:** continue an interactive session when its usage limit resets ([7305060](https://github.com/s3ntin3l8/mullion-session-manager/commit/73050607770fefbc82bae8917f13801163b4ff4a))
* **sessions:** hold queued human prompts while the human types in a remote host's terminal ([3f5e5b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/3f5e5b5a6b362ab01068c9abcda3368b52c42a77))
* **sessions:** move a worktree's state, uncommitted work included, between hosts ([2f26f56](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f26f5615f94e50e674713bcba3c2313a73399bf))
* **sessions:** notify the parent session when a child finishes or exits ([ad70924](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad70924db622482c89515554d768c13870a1345e))
* **sessions:** REST API to queue a prompt for a session ([bea81ef](https://github.com/s3ntin3l8/mullion-session-manager/commit/bea81ef1721f53e451538d6e6c6884870de684f3))
* **sessions:** start a side session or hand a conversation to another agent CLI ([55c79d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/55c79d7ef48882eae43af2748bdf7a99f29fdf38))
* **sessions:** tell the parent when a child is waiting for approval or an answer ([c39cf0f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c39cf0f6f81dc946a4ea4883d371efaf7c632e76))
* **tasks:** adopt the remote head when a task's PR branch was rebased outside the worker ([70d4fba](https://github.com/s3ntin3l8/mullion-session-manager/commit/70d4fbafccefe5cd551664073c40b84f702fff34))
* **tasks:** cap task workers per host on top of the global cap ([b7ea102](https://github.com/s3ntin3l8/mullion-session-manager/commit/b7ea10272b63e5fceb0837920f15ef24552c5b63))
* **tasks:** seed a demo task parked on a timed-out CI check for the tasks-detail scene ([7bac08f](https://github.com/s3ntin3l8/mullion-session-manager/commit/7bac08f82ab23400f7a2db1bb7f44712e4f24c48))
* **tasks:** show when an inconclusive review will be retried automatically ([a33cbb5](https://github.com/s3ntin3l8/mullion-session-manager/commit/a33cbb59ac02586cc0c42b7e1acffe07b9c73ac4))
* **tasks:** tell CI timeouts from real failures and offer re-running failed jobs ([217c8a1](https://github.com/s3ntin3l8/mullion-session-manager/commit/217c8a1a297f82b410246d670fd861a8690ce1a1))
* **uiux:** add "Ask in side session" and "Continue in…" to session menus ([742d484](https://github.com/s3ntin3l8/mullion-session-manager/commit/742d484459db22d458ede6061507d6a0e9939316))
* **uiux:** add a "Watch pull request" toggle to sessions ([438223f](https://github.com/s3ntin3l8/mullion-session-manager/commit/438223f290dfe37979e46d8c415441bd77f316ec))
* **uiux:** comment on diff lines and send the comments to an agent ([f47b7fc](https://github.com/s3ntin3l8/mullion-session-manager/commit/f47b7fc13b38a437c558dbf440ffefc555bbfb2a))
* **uiux:** queue follow-up prompts from a session's menu ([8b85a81](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b85a81594e38f86588877872a478083c98377c5))
* **uiux:** read a subagent's conversation from its chip ([14b2d0c](https://github.com/s3ntin3l8/mullion-session-manager/commit/14b2d0c7a82d27a92560c2e3129ff1e5b6ab8b6b))
* **uiux:** show which sessions use the most memory when the host runs low ([d64abbd](https://github.com/s3ntin3l8/mullion-session-manager/commit/d64abbd5efc91ed35ec74f3916bf0e6ed3ce6e08))
* **uiux:** warn when the host is running low on memory ([a2c1aba](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2c1aba0e7378a8d3b99fc8c537480a3bf70c70d))


### Bug Fixes

* **hooks:** offer DeepSeek-Flash from the mcode MiniMax subscription in the model dropdown ([6f7aa5a](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f7aa5a174d3d475c5cd7bed70f4ce63a7e8b473))
* **macos:** run Mullion Server.app as a fixed, prebuilt launcher that starts the real node ([869326e](https://github.com/s3ntin3l8/mullion-session-manager/commit/869326e315ac6e292cc4252cbe05e218fcef3106))
* **projects:** offer git init when the add-project path came from the name ([#4056](https://github.com/s3ntin3l8/mullion-session-manager/issues/4056)) ([b1bd554](https://github.com/s3ntin3l8/mullion-session-manager/commit/b1bd5548830ed7e3da262a219881f12bb5aa2668))
* **sessions:** spawn_child_session creates the session after preparing a checkout on a new host ([4614ba6](https://github.com/s3ntin3l8/mullion-session-manager/commit/4614ba622549f15339eee2c256e896cbd5a47ff7))
* **sessions:** stop one out-of-memory kill from taking down the session or the server ([b40082b](https://github.com/s3ntin3l8/mullion-session-manager/commit/b40082b906d642e0c84357e71947cb10eee96b9c))
* **tasks:** auto-rebase by rebasing onto a diverged remote head, never merging the default branch ([e5aa072](https://github.com/s3ntin3l8/mullion-session-manager/commit/e5aa072a5d4f7cfa42ca39769f07d6eba1fcdc47))
* **tasks:** clear a held workflow-change approval when the branch no longer edits workflows ([e39db55](https://github.com/s3ntin3l8/mullion-session-manager/commit/e39db556a519c843553bc00ccdfc5770023067ea))
* **tasks:** clear stale needs-a-human reasons when the PR state no longer matches ([5ff96c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ff96c3ce175d3b9db8bc1c818ec0b9c446e5a77))
* **tasks:** hold a queued task at dispatch when its agent's Runway quota runs out ([46c080c](https://github.com/s3ntin3l8/mullion-session-manager/commit/46c080cc23fc1c51c64bc48dd8f2efede22472c9))
* **tasks:** let a review be requested again when the previous run on the commit failed ([268b254](https://github.com/s3ntin3l8/mullion-session-manager/commit/268b2542b0dfa17a0e3ad4f56a5dd1807702aea5))
* **tasks:** retry transient GitHub request failures instead of failing the task ([809055c](https://github.com/s3ntin3l8/mullion-session-manager/commit/809055c1f900af8c32e5efc092f08278a4e5c512))
* **tasks:** treat a review provider rate limit as an outage, not a stuck review ([d87a518](https://github.com/s3ntin3l8/mullion-session-manager/commit/d87a5183e6cff4ea383038302bc5f1427a20c689))
* **tasks:** turn an unfixable red check into a fix task and resume the parked task when it lands ([5c3768c](https://github.com/s3ntin3l8/mullion-session-manager/commit/5c3768c02e25c50b58ee59a2dae5ec20891dd1d6))
* **tasks:** update a behind task PR by rebasing, not GitHub's merge update-branch ([eb43aef](https://github.com/s3ntin3l8/mullion-session-manager/commit/eb43aef31b7fc38bfe7d1bbe2109a035192feb56))
* **uiux:** install deterministic matchMedia default for jsdom 31.1+ ([#4128](https://github.com/s3ntin3l8/mullion-session-manager/issues/4128)) ([0e1dda8](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e1dda8f0b611f5a4e3a9aa754ee6c2f32e0ac0f))
* **uiux:** move SetupBadge button out of dockview's role=tab ([b38d4f8](https://github.com/s3ntin3l8/mullion-session-manager/commit/b38d4f8e81525f91667aab1571f95caf43b7d568))
* **uiux:** pane tab nests interactive controls inside dockview's role=tab ([ba81c3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/ba81c3ec8779d27759ca34597e09bdbc29954bf2))
* **uiux:** point the pr-watch visual scene at the row's real title ([#4142](https://github.com/s3ntin3l8/mullion-session-manager/issues/4142)) ([67b54f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/67b54f042e0b667fabb3197a46385b1cc3e819ff))
* **uiux:** task sidebar actions and hints are scattered when a PR awaits merge ([aed2b0c](https://github.com/s3ntin3l8/mullion-session-manager/commit/aed2b0c72b1c6752f39d3dfed1a731e838862a1e))

## [0.3.81](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.80...v0.3.81) (2026-12-18)


### Features

* **dock:** give a workspace-pinned project its Dock section ([b087e84](https://github.com/s3ntin3l8/mullion-session-manager/commit/b087e8430b8df2f22df50229b3c62b5d8613fe00)), closes [#4014](https://github.com/s3ntin3l8/mullion-session-manager/issues/4014)
* **git:** report pack and temp-file growth in the clone health check ([f36a79e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f36a79eb66af7438fbab0b4bbab6704eca0f11b6))
* **hooks:** serve a subagent's transcript ([e31368e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e31368e5a028749d131bcb18547cee91a314c2f7))
* **sessions:** let a parent interrupt its child's current turn ([14d6bad](https://github.com/s3ntin3l8/mullion-session-manager/commit/14d6badbbd07c3b2b0a71ac967b552089c703e49))
* **sessions:** let an agent show a chart or mockup in a dashboard pane ([0b6b1d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/0b6b1d536dbf18773382158b4ac1b9525e3843ac))
* **sessions:** list the models an agent can spawn a child with ([#4057](https://github.com/s3ntin3l8/mullion-session-manager/issues/4057)) ([772cfb2](https://github.com/s3ntin3l8/mullion-session-manager/commit/772cfb2831b8fccaf7c07f6b014eccb0d4e5d001))
* **sessions:** make spawn_child_session safe to retry with a request id ([701b8b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/701b8b65b4009e00d77869ef9c7939894ef826c3))
* **sessions:** opt-in exit status for session wait ([#4055](https://github.com/s3ntin3l8/mullion-session-manager/issues/4055)) ([5ef0a80](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ef0a804834451ef83bf2c7ec0987a127718d7db))
* **sessions:** persist the session message queue across restarts ([c46a527](https://github.com/s3ntin3l8/mullion-session-manager/commit/c46a527ffbaf8ef63e29084ed91c0049a1aa1b17))
* **sessions:** return the child's final message from wait_for_session ([d6dc21f](https://github.com/s3ntin3l8/mullion-session-manager/commit/d6dc21fdf0a66db8151a1baac0485e2d34adca4b))
* **storage:** reorganize disk cleanup settings and estimate Turborepo by age ([#4018](https://github.com/s3ntin3l8/mullion-session-manager/issues/4018)) ([312db7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/312db7de27333544c9c9a17a064dcb7a28a4c96c))
* **tasks:** send an approved task back to its worker with feedback ([19ae4e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/19ae4e30fb2abea1b53fc7d302d2c426e15c4285))
* **tasks:** show the diff of a held workflow change before approval ([#4017](https://github.com/s3ntin3l8/mullion-session-manager/issues/4017)) ([f48cb79](https://github.com/s3ntin3l8/mullion-session-manager/commit/f48cb79c001d5cfdbb7f31196fd7ce5bacc6a1e2))
* **uiux:** offer to kill child sessions when killing their parent ([#4075](https://github.com/s3ntin3l8/mullion-session-manager/issues/4075)) ([3cd07e2](https://github.com/s3ntin3l8/mullion-session-manager/commit/3cd07e25af6e8733ac64628aee04c8fd9b41d199))
* **uiux:** show line numbers in diffs ([#4042](https://github.com/s3ntin3l8/mullion-session-manager/issues/4042)) ([dbb7f10](https://github.com/s3ntin3l8/mullion-session-manager/commit/dbb7f1038adca3a8c61e1053c3f03962cf5b1281))


### Bug Fixes

* **devices:** reject a device create whose AVD name is not a real AVD or looks like a CLI flag ([4cbf0a5](https://github.com/s3ntin3l8/mullion-session-manager/commit/4cbf0a5ae133b7747b39c27cb8eeb0ecac0ae4f6))
* **git:** remove a failed fetch's orphaned tmp_pack, give fetch 5 minutes, back off timeouts ([#4064](https://github.com/s3ntin3l8/mullion-session-manager/issues/4064)) ([668bfea](https://github.com/s3ntin3l8/mullion-session-manager/commit/668bfea7d04c882aa0305535fcffb3edc61a952a))
* **hosts:** git pull/checkout/rebase on a remote host 415 for want of a JSON content-type ([f60dc9c](https://github.com/s3ntin3l8/mullion-session-manager/commit/f60dc9c5b243600f4d0119ad32e9567c80e0760d))
* **macos:** rebuild native modules when node's ABI changed ([#4019](https://github.com/s3ntin3l8/mullion-session-manager/issues/4019)) ([80a4571](https://github.com/s3ntin3l8/mullion-session-manager/commit/80a4571db5eaea08020e16850ad2daf5f0aa4594))
* **review-relay:** persist the sent review history across restarts ([3c74ad0](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c74ad0bc455c5cb515cded2984252ce4bf15997)), closes [#4004](https://github.com/s3ntin3l8/mullion-session-manager/issues/4004)
* **sessions:** make mullion task usable from an operator shell and list archived tasks ([#4073](https://github.com/s3ntin3l8/mullion-session-manager/issues/4073)) ([6da5f6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/6da5f6e4e6abdf6497117a9af429227909105ba1))
* **tasks:** clear archivedAt when a relabel revives an archived task and show Unarchive for any archived task ([#4070](https://github.com/s3ntin3l8/mullion-session-manager/issues/4070)) ([7fab944](https://github.com/s3ntin3l8/mullion-session-manager/commit/7fab944a426066b9fe069da57094e8100ca081e0))
* **tasks:** fetch only the default branch for a task's base ref and say why a fetch failed ([9ee2c7a](https://github.com/s3ntin3l8/mullion-session-manager/commit/9ee2c7a6168d2cb668f17f217a400c5698aed298))
* **tasks:** keep rate-limit resets when event persistence is off ([cc1cc65](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc1cc65bdf8a456daa9c3d439aedea3345bfd742)), closes [#3984](https://github.com/s3ntin3l8/mullion-session-manager/issues/3984)
* **tasks:** park an approved task when a required non-Actions check like CodeQL is red ([095a7f6](https://github.com/s3ntin3l8/mullion-session-manager/commit/095a7f6c8d89c402abae676a70fc8b5ad71e9328))
* **tasks:** refund an outrun auto-rebase from the push-time ancestry fact ([#4045](https://github.com/s3ntin3l8/mullion-session-manager/issues/4045)) ([399c08f](https://github.com/s3ntin3l8/mullion-session-manager/commit/399c08f71406a2b975a0362efe9bbdc55a0b62f3))
* **tasks:** say that comment returns stop over the read cap ([#4007](https://github.com/s3ntin3l8/mullion-session-manager/issues/4007)) ([7f1dc61](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f1dc6107d9c406eb235c72820d7fe3bc36b2080))

## [0.3.80](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.79...v0.3.80) (2026-12-13)


### Bug Fixes

* **tasks:** only pass trusted authors' review comments to workers ([#4000](https://github.com/s3ntin3l8/mullion-session-manager/issues/4000)) ([6576d91](https://github.com/s3ntin3l8/mullion-session-manager/commit/6576d91c646a6f5fc7bb09ba57d53fb8bb17b61b))
* **tasks:** read all review comments and pass review history to reviewers ([#4003](https://github.com/s3ntin3l8/mullion-session-manager/issues/4003)) ([d344dd8](https://github.com/s3ntin3l8/mullion-session-manager/commit/d344dd8ded5e92c7d7c8bf7ac056188a8d0f50ea))

## [0.3.79](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.78...v0.3.79) (2026-12-11)


### Features

* **sessions:** restore a session after the host reboots ([#3966](https://github.com/s3ntin3l8/mullion-session-manager/issues/3966)) ([45eb0fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/45eb0fb2a1964ecdc0661729bb9ae06b5ffa6877))

## [0.3.78](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.77...v0.3.78) (2026-12-10)


### Features

* **macos:** give Mullion Server.app an icon ([22fc4bd](https://github.com/s3ntin3l8/mullion-session-manager/commit/22fc4bd473b84cf5daad854d3ca77a66e1d8bdff))
* **macos:** report whether Mullion Server has Full Disk Access ([d9b1e72](https://github.com/s3ntin3l8/mullion-session-manager/commit/d9b1e72840bc9a55739252d9c7522dffe9b01b27))

## [0.3.77](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.76...v0.3.77) (2026-12-09)


### Bug Fixes

* **macos:** build Mullion Server.app from a Homebrew node instead of refusing it ([27d0e3b](https://github.com/s3ntin3l8/mullion-session-manager/commit/27d0e3bba92f7b9bd7eb73117492fc0e4e8246ed))

## [0.3.76](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.75...v0.3.76) (2026-12-09)


### Features

* **devices:** enable physical iPhones in the device manager, kinds report and routes ([4f715c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f715c149a2d7489874e3cb9cf9700e90859990e))
* **devices:** physical iPhone driver actions (screenshot, tap, swipe, text, buttons, openurl, logs) ([0386c31](https://github.com/s3ntin3l8/mullion-session-manager/commit/0386c31c493931ce40a6fd9f22afb9746537b16d))
* **devices:** syslog stream for a physical iPhone's logs action ([2d6c777](https://github.com/s3ntin3l8/mullion-session-manager/commit/2d6c77785b03aa48535eb1ea9afc69b33f99dcae))
* **devices:** usbmuxd client and physical iPhone discovery ([e35f444](https://github.com/s3ntin3l8/mullion-session-manager/commit/e35f4441d2f59b1f1bb8da1faee86cbac88e103d))
* **devices:** WebDriverAgent runner and forwarded HTTP client for a physical iPhone ([5e96be8](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e96be8c8ea6bdb1cff50ae575345cca5d7358f2))
* **hosts:** agents report the server's public URL as the dashboard link ([36a487f](https://github.com/s3ntin3l8/mullion-session-manager/commit/36a487f7fc452a66bbb1d21d65092e89dbb1a049))
* **hosts:** configure the public dashboard URL and the agent pairing address in the UI ([f8ef83d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8ef83dcb641dbd0fde993f68364d7df0101394f))
* **hosts:** expose and flag stale agent CLI versions on remote hosts ([df104e8](https://github.com/s3ntin3l8/mullion-session-manager/commit/df104e8c6099745ba367ad4efac7f32a1b35d03f))
* **hosts:** recognise a re-paired machine by a stable fingerprint and offer to adopt its old host ([9bf603d](https://github.com/s3ntin3l8/mullion-session-manager/commit/9bf603df13ca6ab558fe82beadb62b6179db78ed))
* **storage:** add the turbo cache as a pruneable build cache ([c6a461f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c6a461f8c33dd19b59bfbfcc27cf7ec9039c796c))
* **storage:** prune build output inside kept worktrees ([9f7f19e](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f7f19e27c08b47d9e39b5e01a1d8f9eff0ce4c5))
* **tasks:** a configurable quota headroom for the Runway claim gate ([02c0fbb](https://github.com/s3ntin3l8/mullion-session-manager/commit/02c0fbb7c65fe3cac3e304e28c0bd8bad4447e7a))
* **tasks:** add a Not blocked view to the Task Master board filter ([6fdec47](https://github.com/s3ntin3l8/mullion-session-manager/commit/6fdec47b583764af72a7b004fbd5005839a4cb82))
* **tasks:** push a finished auto-rebase for a worker that did not call mullion task push ([ed3d74f](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed3d74fd3d13eed4acd3166cde85d8b3aae4db2d))
* **tasks:** push the task branch when a remote task fails or is parked ([cc20cef](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc20cef901e921eaa9be1c93ba5c0800e3b1a16a))


### Bug Fixes

* **github:** the GitHub API error body is empty when the response body read fails ([6c401d8](https://github.com/s3ntin3l8/mullion-session-manager/commit/6c401d83997c98f16bc5fc50ba9a3d20d5a19820))
* **hosts:** a timed-out agent-CLI probe no longer makes placement refuse the host ([#3912](https://github.com/s3ntin3l8/mullion-session-manager/issues/3912)) ([f62971d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f62971d8e1d71a29396960a372add709923beb52))
* **hosts:** fail over to the next SSH agent bridge when the selected one's agent is dead ([60b8cfe](https://github.com/s3ntin3l8/mullion-session-manager/commit/60b8cfe46470e21a606f4d6d771d4613ccd78ff1))
* **hosts:** heal a remote task whose Stop was lost instead of failing it at the budget ([7d9221d](https://github.com/s3ntin3l8/mullion-session-manager/commit/7d9221d33c8f68b6feb8b579bd383e9c38ff56f3))
* **hosts:** recreate a missing install.json at agent startup ([cb3b954](https://github.com/s3ntin3l8/mullion-session-manager/commit/cb3b9540649f5e59f9d929dafa8d90c3d3dcc408))
* **hosts:** repair an incomplete or stale install.json at startup ([99b0c19](https://github.com/s3ntin3l8/mullion-session-manager/commit/99b0c19253f4453009bce70bc8e1797b0a113fa6))
* **hosts:** resolve agent CLIs in one login shell instead of 9–16 concurrent ones ([54acd31](https://github.com/s3ntin3l8/mullion-session-manager/commit/54acd31a48edbb8d011cb1cee52f8a694313c40b))
* **macos:** Mullion Server.app built from Homebrew node cannot start (missing libnode) ([c0e4bba](https://github.com/s3ntin3l8/mullion-session-manager/commit/c0e4bba687ae8e3f83bc3774f2bb16642d21118c))
* **macos:** rotate the launchd job's out/err logs so they cannot grow without bound ([e1e3d50](https://github.com/s3ntin3l8/mullion-session-manager/commit/e1e3d50168aa268d1c8a85fec53b0d979376ac23))
* **projects:** a superseded duplicates check no longer clears the checking state early ([5987ff2](https://github.com/s3ntin3l8/mullion-session-manager/commit/5987ff27fac64b6a50b105fa2d42645c62624285))
* **projects:** create the folder a name-generated path points at ([#3903](https://github.com/s3ntin3l8/mullion-session-manager/issues/3903)) ([5f1f942](https://github.com/s3ntin3l8/mullion-session-manager/commit/5f1f942d60c93aa06d39ebd667fd7a24fcf9f7bd))
* **sessions:** an interactive session that survives a restart loses its hook token until reattached ([e37d5d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/e37d5d5dddea2dec7dfb0243144715fc9cfff37e))
* **sessions:** output a program prints before the first dtach attach is lost from scrollback ([cd92b3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/cd92b3f3bb0e40961958def49b46d90cee14ea35))
* **sessions:** Windows sessions lose the Windows PATH, so claude and node are not found ([84c05b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/84c05b656e9dda6032793b706427832df374992b))
* **tasks:** a rate-limit park during a Reject spell must resume with the human's feedback ([73df955](https://github.com/s3ntin3l8/mullion-session-manager/commit/73df955de31edbf30670511ed4c657b43ed99f80))
* **tasks:** a task with no PR and a GitHub error no longer shows "Waiting for the review to start" ([d343d2e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d343d2ef5029eb9928077d1a38fb4f868d8d706b))
* **tasks:** adopt a relay-dispatched review for a task parked as review-inconclusive ([fa70f7f](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa70f7f45aa225c3bcafe0639cdb0f5e297e0dae))
* **tasks:** give a re-review its own Hermes dispatch window and hold on a GitHub rate limit ([0bc1cd7](https://github.com/s3ntin3l8/mullion-session-manager/commit/0bc1cd7d42576170f18beb0c87d46e614340bc78))
* **tasks:** rebase a task branch before push when the default branch changed workflows ([3a72729](https://github.com/s3ntin3l8/mullion-session-manager/commit/3a72729e502ef144f7014ed8a136bc25c94c6959))
* **terminal:** repaint reattached four-row terminals ([50b51e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/50b51e3820811f766239751ccc6149587827cd6c))
* **windows:** preserve PTY-host output before the first attach ([5ca854e](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ca854ec0381a17977ccd71c6fea7ad3161f330e))

## [0.3.75](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.74...v0.3.75) (2026-12-05)


### Features

* **deploy:** link the desktop tray's stable installers from releases and the Add-host card ([#3864](https://github.com/s3ntin3l8/mullion-session-manager/issues/3864)) ([21ea741](https://github.com/s3ntin3l8/mullion-session-manager/commit/21ea7418bb92a559db3fd17c56f70e2aed1f2eeb))
* **hosts:** mullion-host agent configure and macOS wrapper passthrough ([#3871](https://github.com/s3ntin3l8/mullion-session-manager/issues/3871)) ([f9e2337](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9e23375ad38c739752003fd5e60b87ebcac8550))
* **hosts:** report update-status staleness in mullion-host status --json ([#3870](https://github.com/s3ntin3l8/mullion-session-manager/issues/3870)) ([ad926c9](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad926c9e0daf32c9c37041f5ab4dc929d37a054e)), closes [#3865](https://github.com/s3ntin3l8/mullion-session-manager/issues/3865)
* **macos:** run the launchd server from a signed Mullion Server.app wrapper ([#3866](https://github.com/s3ntin3l8/mullion-session-manager/issues/3866)) ([8d565a9](https://github.com/s3ntin3l8/mullion-session-manager/commit/8d565a95719fc77280de3d90f890a2a0e03b5c3c))


### Bug Fixes

* **browser:** isolate the browser data directory in every test suite ([#3869](https://github.com/s3ntin3l8/mullion-session-manager/issues/3869)) ([e33475e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e33475e88f98426c067a78bbe477c5c9292f09e4))
* **projects:** close the duplicate-merge confirm when a re-read drops the pair, and refresh the row counts ([#3868](https://github.com/s3ntin3l8/mullion-session-manager/issues/3868)) ([3eaeeac](https://github.com/s3ntin3l8/mullion-session-manager/commit/3eaeeaca5bd7fd8657dad2cb13c05eb71e33586b))

## [0.3.74](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.73...v0.3.74) (2026-12-05)


### Features

* **deploy:** installer JSON mode and pairing-code parity ([#3858](https://github.com/s3ntin3l8/mullion-session-manager/issues/3858)) ([94de2e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/94de2e70bc313c2416e2624863bcff0cd2e9f20f))
* **hosts:** mullion-host machine CLI — status, pair and update ([#3860](https://github.com/s3ntin3l8/mullion-session-manager/issues/3860)) ([cf3cf03](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf3cf03aea473d253d62dd7ec5ef09e4dbff1b44))


### Bug Fixes

* **hooks:** skip the destructive-tool confirm in skip-permissions Claude Code sessions ([#3862](https://github.com/s3ntin3l8/mullion-session-manager/issues/3862)) ([2f58f4c](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f58f4c11baf110a8d9d1b1a3f66ff033a46d1d4))
* **uiux:** keep a docked coordinator's cross-project children in the sidebar ([#3857](https://github.com/s3ntin3l8/mullion-session-manager/issues/3857)) ([59051a1](https://github.com/s3ntin3l8/mullion-session-manager/commit/59051a1611819afa4fa17a5df6eb524d57aa541b))

## [0.3.73](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.72...v0.3.73) (2026-12-05)


### Features

* **devices:** create an emulator from the sidebar's Devices view ([#3756](https://github.com/s3ntin3l8/mullion-session-manager/issues/3756)) ([1f76be8](https://github.com/s3ntin3l8/mullion-session-manager/commit/1f76be899169e84d8c5d5779e1f7e27bfaf9665d))
* **devices:** pair a phone by scanning a QR code ([#3757](https://github.com/s3ntin3l8/mullion-session-manager/issues/3757)) ([c54bd9f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c54bd9f9ddd40554ae9280f7c3386449e023e538))
* **devices:** pair a phone from the sidebar's Devices view ([#3751](https://github.com/s3ntin3l8/mullion-session-manager/issues/3751)) ([4be66d2](https://github.com/s3ntin3l8/mullion-session-manager/commit/4be66d292b93ec6e396013b7aa7093c43983c45c))
* **devices:** say when a secure window is why the panel is black ([e9840d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/e9840d508b094729c4c817c62467976d4324cee3))
* **devices:** say why a host offers no Android devices ([#3776](https://github.com/s3ntin3l8/mullion-session-manager/issues/3776)) ([61d16fa](https://github.com/s3ntin3l8/mullion-session-manager/commit/61d16fabdc29a54700e5a39fde56e6f5c839e455))
* **devices:** show a phone's screen inside the right sidebar's Devices view ([#3752](https://github.com/s3ntin3l8/mullion-session-manager/issues/3752)) ([f757a8d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f757a8d4745ce4b5a81a5c3bad44a93fcfd741a9))
* **devices:** use an installed Android SDK when the DEVICE_* paths are unset ([#3777](https://github.com/s3ntin3l8/mullion-session-manager/issues/3777)) ([567b8d4](https://github.com/s3ntin3l8/mullion-session-manager/commit/567b8d493bbd3d318af542f19d7ce06debe8bd7e))
* **dock:** decide agent control of Docker-discovered dock controls ([b153c2a](https://github.com/s3ntin3l8/mullion-session-manager/commit/b153c2ae01abe333da82838fda94a5366ce0f999))
* **files:** expose project file read/write to agents via the control socket / MCP ([da8468e](https://github.com/s3ntin3l8/mullion-session-manager/commit/da8468e76468443e951c95c1b8b67548b23cbb32))
* **hooks:** answer wait_for_session and wait_for_review as MCP tasks ([#3716](https://github.com/s3ntin3l8/mullion-session-manager/issues/3716)) ([79d108a](https://github.com/s3ntin3l8/mullion-session-manager/commit/79d108a8f63578faaa224e90e113dc28c07222d7))
* **hooks:** park a MiniMax Token Plan quota until its window resets ([#3732](https://github.com/s3ntin3l8/mullion-session-manager/issues/3732)) ([2c3ab37](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c3ab3708f78d3620e0006c490d352a7bb7f57fb))
* **hooks:** serve MCP 2026-07-28 next to 2025-11-25 from the stdio server ([#3710](https://github.com/s3ntin3l8/mullion-session-manager/issues/3710)) ([11d2f93](https://github.com/s3ntin3l8/mullion-session-manager/commit/11d2f93932a03b372e7a9051aa7e126a1f80b587))
* **previews:** preview a pull request from a fork ([dad740c](https://github.com/s3ntin3l8/mullion-session-manager/commit/dad740c26c62752d2d3096e47bf702e8745dc74a))
* **skills:** make issue-filing conventions their own workflow-wizard question ([68c1b45](https://github.com/s3ntin3l8/mullion-session-manager/commit/68c1b45c62c1eaa82afb5a9c2926d5e83c2543b8))
* **tasks:** sync task state with GitHub issue status ([#3715](https://github.com/s3ntin3l8/mullion-session-manager/issues/3715)) ([2c65b0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c65b0e4a2e90158acf17e28c591751b9be83970))
* **tasks:** workflow-approval carry-forward and strict workflow reads on remote hosts ([#3722](https://github.com/s3ntin3l8/mullion-session-manager/issues/3722)) ([c3fea50](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3fea502753a270aaef8749cf3bdf770cd3ed1ca))


### Bug Fixes

* **devices:** a fresh emulator binds a stale adb transport id and never streams ([c56162c](https://github.com/s3ntin3l8/mullion-session-manager/commit/c56162c53d5449ebdb18ccab78911d5b3414759c))
* **devices:** starting a device can reuse a port another live emulator holds ([3f232be](https://github.com/s3ntin3l8/mullion-session-manager/commit/3f232bef0920b647c394619399dbfb6fb0a2f084))
* **devices:** the pairing flow's Host dropdown spans the field ([#3763](https://github.com/s3ntin3l8/mullion-session-manager/issues/3763)) ([88b9bb9](https://github.com/s3ntin3l8/mullion-session-manager/commit/88b9bb9b86b1925ac0a50b82da591e9087a22a58))
* **dock:** docks.stop must use the running docker-logs row before re-discovering the control ([ed68c21](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed68c21a076bd979d2db530a04e87a13e7048533))
* **git:** route the six inline cwd guards through isSafeAbsolutePath ([#3779](https://github.com/s3ntin3l8/mullion-session-manager/issues/3779)) ([679f2a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/679f2a89e8766edc815aaebe790e10407b4ca48f))
* **git:** scan the raw path for a ".." segment, not the normalized one ([#3761](https://github.com/s3ntin3l8/mullion-session-manager/issues/3761)) ([3e0aa39](https://github.com/s3ntin3l8/mullion-session-manager/commit/3e0aa393c8af8502368dc064502a692eaa72bc2e))
* **hooks:** make the session_start hook tests independent of execution order ([#3839](https://github.com/s3ntin3l8/mullion-session-manager/issues/3839)) ([93292d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/93292d5ba79f1fc4947346ee12f10dbaed7e09b7))
* **hooks:** record Claude Code's usage-limit text and reset so a task can park ([fa99e6c](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa99e6cbd2abdca96f8e26290c62b3e76f665db4))
* **hooks:** report an mcode quota once, and record that MiniMax states no reset ([#3727](https://github.com/s3ntin3l8/mullion-session-manager/issues/3727)) ([803202b](https://github.com/s3ntin3l8/mullion-session-manager/commit/803202baf41ed201c498fd06d73ef6fea6cbfe32))
* **hosts:** sessions placed on a deleted host are polled forever and logged as unreachable ([#3723](https://github.com/s3ntin3l8/mullion-session-manager/issues/3723)) ([bc3416b](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc3416b285d3a9a85bb6e5d7c61393190d0bc64c))
* **mobile:** fit short terminal panes with the keyboard open ([70c8b0d](https://github.com/s3ntin3l8/mullion-session-manager/commit/70c8b0deaaffbf8c68d159624636c599f2607cc4))
* **mobile:** MobileKeyBar Ctrl one-shot is never consumed by key-bar key presses ([2417d56](https://github.com/s3ntin3l8/mullion-session-manager/commit/2417d565d3476ca014c5ada29512c27ae7424639))
* **projects:** Edit project dialog vanishes while the mouse is held down ([#3741](https://github.com/s3ntin3l8/mullion-session-manager/issues/3741)) ([175a0b0](https://github.com/s3ntin3l8/mullion-session-manager/commit/175a0b0e2595f8c66f358c5ce70396e14322b1c2))
* **sessions:** an auto-opened child breaks the phone's one-pane view and reopens after close ([#3849](https://github.com/s3ntin3l8/mullion-session-manager/issues/3849)) ([e38e7c6](https://github.com/s3ntin3l8/mullion-session-manager/commit/e38e7c66bee25d7cbdb0aeec5ad5489b665f4e77))
* **sessions:** keep the fake adb in place while the device boots ([#3740](https://github.com/s3ntin3l8/mullion-session-manager/issues/3740)) ([e51344e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e51344e0baa25c00c2d73c3d40ea7deb2e7d8f7f))
* **settings:** read MULLION_SESSION_CPU_QUOTA and LOG_LEVEL from the config ([#3720](https://github.com/s3ntin3l8/mullion-session-manager/issues/3720)) ([4365d97](https://github.com/s3ntin3l8/mullion-session-manager/commit/4365d97529846d26db08b736589eee958d6bc5e1))
* **storage:** don't let an SSH login block opencode compaction, and wrap cleanup notes ([#3803](https://github.com/s3ntin3l8/mullion-session-manager/issues/3803)) ([fbdea7a](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbdea7a1b858572b8e318ac82178bd4c043de8a0))
* **tasks:** a failed workflow run with no check run must not deadlock auto-approve ([c21c18d](https://github.com/s3ntin3l8/mullion-session-manager/commit/c21c18dab2a2d8784efb805aae547f667f6c9ee1))
* **tasks:** a rate-limited round must not advance to review or spend a round ([cb7e055](https://github.com/s3ntin3l8/mullion-session-manager/commit/cb7e055f0686f8e615320c81c86cb88c49054681))
* **tasks:** a same-tree amended commit must not hold the review silently ([e4f3456](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4f3456d08c266c7690f044f037a4d252e5823d9))
* **tasks:** a worker that never started must not be stall-nudged and failed as stalled ([0a53824](https://github.com/s3ntin3l8/mullion-session-manager/commit/0a53824f406a36ecbaedbb24c01137167b8a3cd3))
* **tasks:** carry a workflow-change approval forward while the workflow change is unchanged ([#3718](https://github.com/s3ntin3l8/mullion-session-manager/issues/3718)) ([f93fde5](https://github.com/s3ntin3l8/mullion-session-manager/commit/f93fde55ea0d0d675002836571523b1e2671a84d))
* **tasks:** defer the budget failure while a finished worker's worktree cannot be read ([a899eb5](https://github.com/s3ntin3l8/mullion-session-manager/commit/a899eb581a5eb59fbdee91ee7a75a4d9d31c2c07))
* **tasks:** detect a superseded (rebase-emptied) branch on remote-hosted worktrees ([e4d5116](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4d5116520d6578b6470cb6469a1a2367f2e45e7))
* **tasks:** don't make a PR closed-then-reopened terminal for its reviewing task ([e24b112](https://github.com/s3ntin3l8/mullion-session-manager/commit/e24b112fd8a940509133353c36a201d26f7d6532))
* **tasks:** heal done tasks stuck on "PR open — needs merge" after a manual merge ([6ba36bf](https://github.com/s3ntin3l8/mullion-session-manager/commit/6ba36bf350fc75bcb8b48ef104be8588f5c811fa))
* **tasks:** redirect a restored task-detail panel to the sidebar ([#3706](https://github.com/s3ntin3l8/mullion-session-manager/issues/3706)) ([cf9d60c](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf9d60c5b6d99766340ae609c3a12e0c7f716d4e))
* **tasks:** resume a rate-limit-parked task with its parked round, not a retry prompt ([e3d9bd5](https://github.com/s3ntin3l8/mullion-session-manager/commit/e3d9bd53495eb85de5180400e5760d85f0a159cb))
* **tasks:** retire the dock TaskDetail panel ([#3712](https://github.com/s3ntin3l8/mullion-session-manager/issues/3712)) ([de3e9b4](https://github.com/s3ntin3l8/mullion-session-manager/commit/de3e9b44007a09758787a1ea9c6ae878c4d4455a))
* **tasks:** say when a rate-limited rebase holds the review, and judge it in-window ([#3850](https://github.com/s3ntin3l8/mullion-session-manager/issues/3850)) ([5a70fea](https://github.com/s3ntin3l8/mullion-session-manager/commit/5a70fead8379828b71c21b9d98396a2e1b7fc0e1))
* **uiux:** hold the demo's scripted sessions until a client attaches, so fold-two-halves keeps its first line ([#3821](https://github.com/s3ntin3l8/mullion-session-manager/issues/3821)) ([ab9b39d](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab9b39dc8edde1d74d54ea1872f163116cc7b23d))
* **uiux:** keep a rate-limit-parked task visibly parked after its reset ([81eb3c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/81eb3c303077047b4cf00f9e3c6a487c29cc1d18))


### Performance Improvements

* **uiux:** render the visual scenes three at a time ([#3773](https://github.com/s3ntin3l8/mullion-session-manager/issues/3773)) ([f2bc1de](https://github.com/s3ntin3l8/mullion-session-manager/commit/f2bc1de358f6f08f2c25565f77b4819f53e3777e))

## [0.3.72](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.71...v0.3.72) (2026-12-02)


### Features

* **browser:** upload files and keep downloads in the session's temp dir ([#3645](https://github.com/s3ntin3l8/mullion-session-manager/issues/3645)) ([b47d7a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/b47d7a08cfaefdbb7049b0872e2331d22f1abc1b))
* **hooks:** confirm destructive MCP tools via elicitation ([#3647](https://github.com/s3ntin3l8/mullion-session-manager/issues/3647)) ([661eea8](https://github.com/s3ntin3l8/mullion-session-manager/commit/661eea8e22977e8872f9c283f43d3cff11c147a0))
* **hooks:** MCP request context, cancellation and long waits on Claude Code ([#3643](https://github.com/s3ntin3l8/mullion-session-manager/issues/3643)) ([0907c29](https://github.com/s3ntin3l8/mullion-session-manager/commit/0907c298b21ca9282ab9a71aa5eee27c1a5f28cb))
* **hosts:** an agent accepts /internal requests only from its outbound channel ([f71179d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f71179d37ce99bab19f117d59c9fa3acfe86079c))
* **hosts:** drop the host address and token columns and keep only a needs re-pair flag ([40326ff](https://github.com/s3ntin3l8/mullion-session-manager/commit/40326ff864e0e0040f727e4ce808552e1fcc0e8d))
* **hosts:** remove the per-host token claim, rotate-token and the token UI ([56955d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/56955d7e1fde635cbf5d9746b0f300b1dd92e66f))
* **hosts:** the primary reaches agent hosts only over the outbound channel ([3d207d3](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d207d34114933e0d63f4d00601bc1f9b3ad2547))
* **review-relay:** wait_for_review — a server-side wait for a landed review ([#3649](https://github.com/s3ntin3l8/mullion-session-manager/issues/3649)) ([27ed94a](https://github.com/s3ntin3l8/mullion-session-manager/commit/27ed94a62600d2daee2f5e544ccec00505b5c1fd))
* **review-relay:** wait_for_review waits on a review the repository's own workflow started ([#3650](https://github.com/s3ntin3l8/mullion-session-manager/issues/3650)) ([97a4a9e](https://github.com/s3ntin3l8/mullion-session-manager/commit/97a4a9eca03e9eb29a8f3e8f0bcb53752ed034ea))
* **tasks:** choose a task's host in Details, and show where it would run before it starts ([#3653](https://github.com/s3ntin3l8/mullion-session-manager/issues/3653)) ([30d8ea3](https://github.com/s3ntin3l8/mullion-session-manager/commit/30d8ea309d167a1934bfa1da1fdbed7f4a60bc12))


### Bug Fixes

* **ci:** cache rcedit for test-windows instead of downloading it per run ([#3681](https://github.com/s3ntin3l8/mullion-session-manager/issues/3681)) ([63d23b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/63d23b638872ad6b471e63c33498d9fdb581ea7e))
* **deploy:** read MULLION_SKIP_SYSTEMD through truthy_flag ([#3680](https://github.com/s3ntin3l8/mullion-session-manager/issues/3680)) ([cf33d78](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf33d782092fb7e8ea4acb5f8ad979a1264c077a))
* **devices:** reject a spawn whose scrcpy server file is missing ([#3667](https://github.com/s3ntin3l8/mullion-session-manager/issues/3667)) ([47ead4d](https://github.com/s3ntin3l8/mullion-session-manager/commit/47ead4d184f9457264dfbfa0976dcd2c41a901d7)), closes [#3547](https://github.com/s3ntin3l8/mullion-session-manager/issues/3547)
* **dock:** stamp nested lockfiles on another host's checkout ([#3659](https://github.com/s3ntin3l8/mullion-session-manager/issues/3659)) ([af6446f](https://github.com/s3ntin3l8/mullion-session-manager/commit/af6446f7bbad96993d7ea8e6d347738a64753644)), closes [#3594](https://github.com/s3ntin3l8/mullion-session-manager/issues/3594)
* **dock:** stop dock and device rows nesting their own controls ([#3679](https://github.com/s3ntin3l8/mullion-session-manager/issues/3679)) ([661ee7b](https://github.com/s3ntin3l8/mullion-session-manager/commit/661ee7b81d0423899a723cea582981c8b4d7db95))
* **github:** write a PR detail's live runs back to the list cache ([#3658](https://github.com/s3ntin3l8/mullion-session-manager/issues/3658)) ([61a2a7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/61a2a7d196efb23a53da60d9f0696dab57b65116))
* **hooks:** an mcode turn that fails on its quota reads as a rate limit ([#3615](https://github.com/s3ntin3l8/mullion-session-manager/issues/3615)) ([5900a54](https://github.com/s3ntin3l8/mullion-session-manager/commit/5900a54470d01fefbd5f99bf123e8726fee8a778))
* **tasks:** a dirty follow-up round asks the worker to commit, then a human ([#3669](https://github.com/s3ntin3l8/mullion-session-manager/issues/3669)) ([f557472](https://github.com/s3ntin3l8/mullion-session-manager/commit/f55747296a4b3fbff556ec96bd84e0df24043ad3)), closes [#3553](https://github.com/s3ntin3l8/mullion-session-manager/issues/3553)
* **tasks:** a flaky CI check re-runs instead of parking, and a green re-run lifts the park ([#3636](https://github.com/s3ntin3l8/mullion-session-manager/issues/3636)) ([bfef67e](https://github.com/s3ntin3l8/mullion-session-manager/commit/bfef67ebdf1dc18e7f4d05704264dfdf6ae4b9b7))
* **tasks:** a non-required check that first goes red after approve sends the task back to review ([#3638](https://github.com/s3ntin3l8/mullion-session-manager/issues/3638)) ([895e41c](https://github.com/s3ntin3l8/mullion-session-manager/commit/895e41ced6ba72bd532feb35d5e249322faec32b))
* **tasks:** a rate-limited auto-rebase worker waits for the provider reset instead of spending the rebase budget ([#3666](https://github.com/s3ntin3l8/mullion-session-manager/issues/3666)) ([bc275ad](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc275ad11142c58d47fd28dab95ed0d13da1e5ac))
* **tasks:** a suggestions-round budget overrun keeps the approved head ([#3668](https://github.com/s3ntin3l8/mullion-session-manager/issues/3668)) ([77231ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/77231ec158666f4d0b4366220a9726ef52a9e65f))
* **tasks:** budget-failure diagnostics collect git status before saying it is unreachable ([#3670](https://github.com/s3ntin3l8/mullion-session-manager/issues/3670)) ([5bd1619](https://github.com/s3ntin3l8/mullion-session-manager/commit/5bd161948ef64f340525579a4f3577f8f8a4dd38))
* **tasks:** hold a review until the worktree head is on the pull request ([#3654](https://github.com/s3ntin3l8/mullion-session-manager/issues/3654)) ([123b59e](https://github.com/s3ntin3l8/mullion-session-manager/commit/123b59e4db123425f7aaf2c50f2d5cd17fae05c1))
* **tasks:** keep an unfinished approving review out of auto-approve ([#3664](https://github.com/s3ntin3l8/mullion-session-manager/issues/3664)) ([cd2d9c6](https://github.com/s3ntin3l8/mullion-session-manager/commit/cd2d9c67b47410cb79986bd9c2fb9f6ad2fc1475))
* **tasks:** keep the provider's rate-limit text off the task card ([#3652](https://github.com/s3ntin3l8/mullion-session-manager/issues/3652)) ([8160c07](https://github.com/s3ntin3l8/mullion-session-manager/commit/8160c07269bd32fc812b231c2905f40bcad06459))
* **tasks:** push an approved head onto a reviewing task's existing PR ([#3665](https://github.com/s3ntin3l8/mullion-session-manager/issues/3665)) ([075ca4d](https://github.com/s3ntin3l8/mullion-session-manager/commit/075ca4dc892ab735f4af48416cbea288b062b9c8))
* **tasks:** recover a head whose only workflow runs were cancelled ([#3655](https://github.com/s3ntin3l8/mullion-session-manager/issues/3655)) ([8a3f58e](https://github.com/s3ntin3l8/mullion-session-manager/commit/8a3f58e93d91e976ebba25c951d0fafee1522cac)), closes [#3609](https://github.com/s3ntin3l8/mullion-session-manager/issues/3609)
* **tasks:** stop issues and reviews from requiring PR-description items a worker can't deliver ([#3675](https://github.com/s3ntin3l8/mullion-session-manager/issues/3675)) ([16bdbb1](https://github.com/s3ntin3l8/mullion-session-manager/commit/16bdbb1a844c11e336eb819ffc3a598b26a778d4))
* **tasks:** the placement preview names the retry's host for a failed task that resumes its branch ([e13c15c](https://github.com/s3ntin3l8/mullion-session-manager/commit/e13c15c5acdbba7f9df45626b9bf7486108b7d5d))
* **worktrees:** a remote dock start lists the host's own branches and reports git's error ([#3626](https://github.com/s3ntin3l8/mullion-session-manager/issues/3626)) ([4265504](https://github.com/s3ntin3l8/mullion-session-manager/commit/4265504e3b5cbe2943a513653f31ebb7e6b1f655))

## [0.3.71](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.70...v0.3.71) (2026-11-29)


### Features

* **devices:** open the dev server and preview URLs on an Android device ([#3580](https://github.com/s3ntin3l8/mullion-session-manager/issues/3580)) ([5965007](https://github.com/s3ntin3l8/mullion-session-manager/commit/5965007afc7e8c0a61617edfd55146dd65951057))
* **hosts:** mark hosts on removed-soon paths as needing re-pair ([7a33648](https://github.com/s3ntin3l8/mullion-session-manager/commit/7a336489f912b760b47dd32a6ffd9d966c684f46))
* **hosts:** remove the agent-side enrollment-token bootstrap and the installer token variables ([23a1cef](https://github.com/s3ntin3l8/mullion-session-manager/commit/23a1cef253df897dbe4d99e143fa4d3db4ece88f))
* **hosts:** remove the gated legacy host paths ([1dc5507](https://github.com/s3ntin3l8/mullion-session-manager/commit/1dc5507b18275628e8377634ea93f69d4de1d0bd))
* **projects:** let a session set its own project's setup recipe ([#3597](https://github.com/s3ntin3l8/mullion-session-manager/issues/3597)) ([51060cf](https://github.com/s3ntin3l8/mullion-session-manager/commit/51060cf5fa541d024c0f3a9709863c0bd8341ee8))
* **uiux:** pin a project to a workspace so it stays in the sidebar and right-sidebar pickers ([#3598](https://github.com/s3ntin3l8/mullion-session-manager/issues/3598)) ([ca2701c](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca2701c6a64bc5a10f2db63c2d95c6c5ec63aabd)), closes [#3537](https://github.com/s3ntin3l8/mullion-session-manager/issues/3537)
* **worktrees:** copy .worktreeinclude files into new worktrees ([#3611](https://github.com/s3ntin3l8/mullion-session-manager/issues/3611)) ([5d1ccbc](https://github.com/s3ntin3l8/mullion-session-manager/commit/5d1ccbc1d3f2e8946c4b119949a7712edbd8d1d0))


### Bug Fixes

* **dock:** a dock dev server waits for the setup recipe before it starts ([#3600](https://github.com/s3ntin3l8/mullion-session-manager/issues/3600)) ([af7bcc8](https://github.com/s3ntin3l8/mullion-session-manager/commit/af7bcc80e676cd43a2538c6fcff155d8ed40dfb5))
* **dock:** a duplicate import and a duplicate helper break the frontend build on main ([25a7082](https://github.com/s3ntin3l8/mullion-session-manager/commit/25a7082f5e591af0ff0cf5165a0f50feddab8298))
* **dock:** compact Dock header, unclipped host tooltip, remote checkout label and Open in browser ([#3589](https://github.com/s3ntin3l8/mullion-session-manager/issues/3589)) ([#3595](https://github.com/s3ntin3l8/mullion-session-manager/issues/3595)) ([92024ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/92024ec8c01f233636d657855dc642ed9ac06f50))
* **github:** the PR sidebar's Checks row says all passed while Merge says CI failing ([#3608](https://github.com/s3ntin3l8/mullion-session-manager/issues/3608)) ([a3b8c4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/a3b8c4ab447fffa650d2590832abd256d1538fad))
* **hosts:** a host's accessible name never says it needs re-pair ([d28e243](https://github.com/s3ntin3l8/mullion-session-manager/commit/d28e24360a2c33250b9a2db1558098e4e5683d18))
* **hosts:** Reject on a pending host needs a confirmation like the other destructive actions ([caa11ba](https://github.com/s3ntin3l8/mullion-session-manager/commit/caa11baee46f08ea791653881cdc8921a8c7e279))
* **hosts:** show a revoked machine identity on the Settings → Hosts row ([0911e27](https://github.com/s3ntin3l8/mullion-session-manager/commit/0911e2763b2895b76262176a9c4d380ab16da770))
* **hosts:** stop polling update status for hosts that cannot answer ([f437259](https://github.com/s3ntin3l8/mullion-session-manager/commit/f437259cc6b65c35afad91fc136d9a980f917356))
* **hosts:** the Rotate token dialog still tells the agent to use the removed enrollment token ([b974163](https://github.com/s3ntin3l8/mullion-session-manager/commit/b97416343597a1962c3177e8de7dd2094298ed30))
* **hosts:** the Settings → Hosts row never shows the deprecation qualifier ([980bc3b](https://github.com/s3ntin3l8/mullion-session-manager/commit/980bc3bc5b40e8c6c5baa21a31600a08ec73f860))
* **mobile:** the phone's Inbox and Settings end above the tab bar, Tasks at touch size, one pane after a kill ([#3603](https://github.com/s3ntin3l8/mullion-session-manager/issues/3603)) ([042377e](https://github.com/s3ntin3l8/mullion-session-manager/commit/042377e8ce85cba6bbd5ef5031dacffc1ba69b03))
* **tasks:** a cancelled required check is not a coverage stall ([5b4c689](https://github.com/s3ntin3l8/mullion-session-manager/commit/5b4c689fb2981c7226c1df03b2a534d71f38b5c5))
* **tasks:** a task held on a cancelled required check has no way out ([3e9440c](https://github.com/s3ntin3l8/mullion-session-manager/commit/3e9440c366b010f5fbeb1b9e528dc6024d9bd221))
* **tasks:** the auto-approve gate approves a head whose check run was cancelled ([66d5c19](https://github.com/s3ntin3l8/mullion-session-manager/commit/66d5c1935bbe707f65f5177a6a6ae8fa43ed4e0b))
* **tasks:** the board card shortens a parked red-CI note to the check name or count ([#3583](https://github.com/s3ntin3l8/mullion-session-manager/issues/3583)) ([c3e6a87](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3e6a872a0e035fa07ce16cfa8c50ca6d8059c75))
* **tasks:** validate check runs before auto-approving successful workflow aggregates ([de7cf06](https://github.com/s3ntin3l8/mullion-session-manager/commit/de7cf06e90ba8272ca3009f27fb6858cdfc32d86))

## [0.3.70](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.69...v0.3.70) (2026-11-27)


### Features

* **hosts:** hosts nobody created wait for approval ([7c79c78](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c79c78757af87381477a338a99d0972774868d9))
* **hosts:** legacy host kinds need MULLION_ALLOW_LEGACY_HOSTS ([71ae807](https://github.com/s3ntin3l8/mullion-session-manager/commit/71ae807f7bc0ae2635563c46f342a127074a6cbd))


### Bug Fixes

* **devices:** an iOS panel no longer renders the Android toolbar before its row loads ([#3542](https://github.com/s3ntin3l8/mullion-session-manager/issues/3542)) ([7805b04](https://github.com/s3ntin3l8/mullion-session-manager/commit/7805b047bfa3d5a8f9d1c157a75c8ed2b912d009))
* **devices:** name the channel's frame cap when a device frame is too big ([d69b9fc](https://github.com/s3ntin3l8/mullion-session-manager/commit/d69b9fc243f0a2b4dbf05ff431014b90dbee6d90))
* **dock:** a dock control that fails to start on a remote host says why ([#3565](https://github.com/s3ntin3l8/mullion-session-manager/issues/3565)) ([de61689](https://github.com/s3ntin3l8/mullion-session-manager/commit/de61689754ac51fb571752c4a621eec0c5f93273))
* **dock:** merge the duplicate hostLabel from [#3560](https://github.com/s3ntin3l8/mullion-session-manager/issues/3560) and [#3565](https://github.com/s3ntin3l8/mullion-session-manager/issues/3565) that broke main ([#3571](https://github.com/s3ntin3l8/mullion-session-manager/issues/3571)) ([d40478d](https://github.com/s3ntin3l8/mullion-session-manager/commit/d40478d8d09bcddc6736f0724a5787276361ca1f))
* **dock:** show where a control runs and stop Run on from contradicting a running control ([#3560](https://github.com/s3ntin3l8/mullion-session-manager/issues/3560)) ([9473e47](https://github.com/s3ntin3l8/mullion-session-manager/commit/9473e47ff87843d95d567739b20872eaced2472d))
* **hooks:** an adopted hook token stops resolving once its scope dies ([fe72652](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe72652d44d1ecbde2454ccc563a873c1055a865))
* **hooks:** mcode's 10s hook timeout ceiling caps the Stop retry below the forwarder's bound ([7c6a021](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c6a02116b8d595b45d6f9852c42119f8344c1c9))
* **hosts:** a redirect from a login gateway is opaque on the enrollment path ([9502c17](https://github.com/s3ntin3l8/mullion-session-manager/commit/9502c1768998e0862368a9ccf047c984b03f0338))
* **hosts:** the "replaced" identity event has no producer after the claim takeover closed ([acbab58](https://github.com/s3ntin3l8/mullion-session-manager/commit/acbab584c809cc31f264c1d73e2313a7de00efb8))
* **previews:** a branch preview passes its port without tripping the reserved PORT key ([#3564](https://github.com/s3ntin3l8/mullion-session-manager/issues/3564)) ([96030b1](https://github.com/s3ntin3l8/mullion-session-manager/commit/96030b197f4582a65fbecbd8374cd07c932ec2a1))
* **sessions:** production comments still point at the removed pty-manager.test.ts ([bf60d79](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf60d7937c712547f1b3ab68ee57e9ba8de657dd))
* **storage:** give Docker prunes a 15-minute timeout instead of the 30 s read timeout ([#3563](https://github.com/s3ntin3l8/mullion-session-manager/issues/3563)) ([007b075](https://github.com/s3ntin3l8/mullion-session-manager/commit/007b075f9e2d9e36aaadef4dac797f46aad1383c))
* **tasks:** a "Start fresh" retry collides with the branch it abandoned ([#3550](https://github.com/s3ntin3l8/mullion-session-manager/issues/3550)) ([56e6c28](https://github.com/s3ntin3l8/mullion-session-manager/commit/56e6c286fdcf400890649a701eb5b78cff60213d))
* **tasks:** a waiting retry's give-up exemption must survive a degraded origin lookup ([2180e48](https://github.com/s3ntin3l8/mullion-session-manager/commit/2180e4802dcec3852960825a657d3e26e608d882))
* **tasks:** re-upload coverage for a stuck non-Actions status on a blocked PR ([9c066af](https://github.com/s3ntin3l8/mullion-session-manager/commit/9c066aff87c076c127c5d7b4e347fc66c8c6635e))

## [0.3.69](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.68...v0.3.69) (2026-11-26)


### Features

* **hosts:** flag legacy host kinds as deprecated ([149b331](https://github.com/s3ntin3l8/mullion-session-manager/commit/149b3314978a09f7c478776a466d4f63bf759194))
* **hosts:** one Re-pair action replaces the rotate entries and Add host issues a pairing code ([fcc7647](https://github.com/s3ntin3l8/mullion-session-manager/commit/fcc7647c0289118a87434da8f4d4955fea6665f6))


### Bug Fixes

* **devices:** an agent host's device panel socket fails with a reason instead of stalling silently ([#3533](https://github.com/s3ntin3l8/mullion-session-manager/issues/3533)) ([b5278b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5278b5aac2ad61132134482696938461643b522))
* **devices:** tolerate an idb_companion cold start of up to 60 s ([#3531](https://github.com/s3ntin3l8/mullion-session-manager/issues/3531)) ([149d5fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/149d5fda0a3279c007d149606e3666b854ab0596))
* **hooks:** hook handlers stamp latches with emitHookEvent's clock, not a fresh Date.now() ([#3528](https://github.com/s3ntin3l8/mullion-session-manager/issues/3528)) ([844783e](https://github.com/s3ntin3l8/mullion-session-manager/commit/844783e0b73a51efa023349df8ce5aa1d9a8d29e))
* **hosts:** a Windows host's session environment shows its PATH intact and no fallback warning ([#3523](https://github.com/s3ntin3l8/mullion-session-manager/issues/3523)) ([2e3b15f](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e3b15fb818c3885186638a64cb8a16e6406322b))
* **hosts:** retry a timed-out interactive-PATH resolve instead of keeping the fallback for the agent's lifetime ([#3534](https://github.com/s3ntin3l8/mullion-session-manager/issues/3534)) ([4846b29](https://github.com/s3ntin3l8/mullion-session-manager/commit/4846b2983490c16128991f7c370e916164e954d9))

## [0.3.68](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.67...v0.3.68) (2026-11-25)


### Features

* **devices:** say why a macOS host offers no iOS Simulator in Settings → Devices ([#3514](https://github.com/s3ntin3l8/mullion-session-manager/issues/3514)) ([cd806ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/cd806aefbdd2989226f2338e9bd4852db74d4725))
* **hosts:** automation tokens that mint one-off pairing codes ([42da8e8](https://github.com/s3ntin3l8/mullion-session-manager/commit/42da8e897d5f6902bc31b5b3a2ed6da14b11d610))


### Bug Fixes

* **devices:** iOS screenshots go through a temp file, not simctl's "-" (Xcode 27) ([#3520](https://github.com/s3ntin3l8/mullion-session-manager/issues/3520)) ([c0f298f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c0f298f6e4d3da104029621cadd374bd99874b4b))
* **devices:** the add form's Name placeholder shows the name an empty field falls back to ([#3518](https://github.com/s3ntin3l8/mullion-session-manager/issues/3518)) ([32b6bde](https://github.com/s3ntin3l8/mullion-session-manager/commit/32b6bde0039235e10a6ed8eaf9a67d0fb12b31bb))
* **devices:** the Xcode capability probe tolerates a slow Mac instead of reading as no iOS support ([#3513](https://github.com/s3ntin3l8/mullion-session-manager/issues/3513)) ([fc7ed29](https://github.com/s3ntin3l8/mullion-session-manager/commit/fc7ed29d30590b8af4aa9452b973f4d89dbe715d))
* **hosts:** a per-host token cannot claim a host that already has a live identity ([67d9186](https://github.com/s3ntin3l8/mullion-session-manager/commit/67d9186528d4692659d794cf62999eb5aeeacb8d))
* **hosts:** an outbound-only host stays offline after it reconnects ([#3521](https://github.com/s3ntin3l8/mullion-session-manager/issues/3521)) ([4a538a1](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a538a1116cbef22770696747a2fa943c850fe75))

## [0.3.67](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.66...v0.3.67) (2026-11-25)


### Features

* **browser:** quick pick of running services, saved pages and recent addresses in the Browser pane ([#3473](https://github.com/s3ntin3l8/mullion-session-manager/issues/3473)) ([db492d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/db492d5cfdfa6c6b2ab23e22d239518a75a54603))
* **browser:** type into the agent browser's page on a touch screen ([#3433](https://github.com/s3ntin3l8/mullion-session-manager/issues/3433)) ([e893c19](https://github.com/s3ntin3l8/mullion-session-manager/commit/e893c19699e733e575afccdfb32bfa3e5487dcde))
* **devices:** create an iOS Simulator from Settings → Devices ([#3421](https://github.com/s3ntin3l8/mullion-session-manager/issues/3421)) ([440d8cd](https://github.com/s3ntin3l8/mullion-session-manager/commit/440d8cd0bbca7e427b22c91cc770e267516af82f))
* **devices:** open preview-target URLs in a simulator, including across hosts ([#3503](https://github.com/s3ntin3l8/mullion-session-manager/issues/3503)) ([f9abd4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9abd4a3bf2c80d3f0dd93934debcd57f153b340))
* **devices:** open the dev server URL in a simulator ([#3493](https://github.com/s3ntin3l8/mullion-session-manager/issues/3493)) ([9befcbf](https://github.com/s3ntin3l8/mullion-session-manager/commit/9befcbf39c4c6d9079d58ee527c97405708327f9))
* **devices:** separate Android and iOS in Settings → Devices and make the simulator list usable ([#3449](https://github.com/s3ntin3l8/mullion-session-manager/issues/3449)) ([291eaac](https://github.com/s3ntin3l8/mullion-session-manager/commit/291eaac2c42f09b74e26c360244b299cd2400084))
* **devices:** wire hostId in PairDeviceDialog and device CLI/control-socket ops ([#3470](https://github.com/s3ntin3l8/mullion-session-manager/issues/3470)) ([dd29d18](https://github.com/s3ntin3l8/mullion-session-manager/commit/dd29d187ab945abe126434485ce65e44026b3ca0))
* **dock:** dev-server port detection and Docker discovery on agent hosts ([#3492](https://github.com/s3ntin3l8/mullion-session-manager/issues/3492)) ([2e19e8e](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e19e8e162a426dfd3497144d37a888c3d0df931))
* **dock:** keyboard-resizable rail and pane dividers ([#3452](https://github.com/s3ntin3l8/mullion-session-manager/issues/3452)) ([469dfbd](https://github.com/s3ntin3l8/mullion-session-manager/commit/469dfbd8f74940c784851883c48df72d48878dda))
* **dock:** port-conflict check for remote launches ([#3482](https://github.com/s3ntin3l8/mullion-session-manager/issues/3482)) ([cf417ce](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf417ce353a6b4c4be525a9504fa89744e34aebf))
* **dock:** run a dock control on a chosen host and make its preview follow it ([#3434](https://github.com/s3ntin3l8/mullion-session-manager/issues/3434)) ([aaa911f](https://github.com/s3ntin3l8/mullion-session-manager/commit/aaa911fda7fb21536f863ecdc40b2aed13c65e50))
* **git:** pull any branch from the Source Control sidebar, and tell rebase apart from pull ([#3444](https://github.com/s3ntin3l8/mullion-session-manager/issues/3444)) ([c4172f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/c4172f03edc3d1ccccde655057b7f6e739282445))
* **hosts:** headless agents redeem a pairing code instead of holding a bootstrap token ([cb2b750](https://github.com/s3ntin3l8/mullion-session-manager/commit/cb2b750242795ed3d9e2204aa0ec92400d340334))
* **hosts:** re-pair an existing host with a host-bound pairing code ([14bd943](https://github.com/s3ntin3l8/mullion-session-manager/commit/14bd943d8eba65d87ee328c3952eda38c243d7e9))
* **hosts:** record host identity events and flag a replaced identity ([2ceb222](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ceb2225fb9e4ffc28ecaca37198c0de7c80f1f2))
* **previews:** branch previews for remote projects ([#3504](https://github.com/s3ntin3l8/mullion-session-manager/issues/3504)) ([152ddee](https://github.com/s3ntin3l8/mullion-session-manager/commit/152ddee39d7390a0e4724cac98b816871fa93698))
* **sessions:** offer the model choice for custom launchers that run an agent ([#3430](https://github.com/s3ntin3l8/mullion-session-manager/issues/3430)) ([33ca0a4](https://github.com/s3ntin3l8/mullion-session-manager/commit/33ca0a4a65603c2bf4f4c0911b373666305213ba))
* **tasks:** propose issues filed by Mullion's own App for human approval ([#3418](https://github.com/s3ntin3l8/mullion-session-manager/issues/3418)) ([e93a82b](https://github.com/s3ntin3l8/mullion-session-manager/commit/e93a82b72082a359bb73a6408847d96b67d428b2))
* **uiux:** a full-height notification panel with status chips and a way back ([#3490](https://github.com/s3ntin3l8/mullion-session-manager/issues/3490)) ([b78e288](https://github.com/s3ntin3l8/mullion-session-manager/commit/b78e2882ddd9f7b57c2e50f9ee624ddf0627b7be))
* **uiux:** add a Tasks section with its own needs-you count to the bell ([#3489](https://github.com/s3ntin3l8/mullion-session-manager/issues/3489)) ([bf12a16](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf12a1673e077d6886f38a9e0523065583867438))
* **uiux:** finish the Task Master integration in the GitHub sidebar rows ([#3496](https://github.com/s3ntin3l8/mullion-session-manager/issues/3496)) ([b6d3cde](https://github.com/s3ntin3l8/mullion-session-manager/commit/b6d3cde869eebc06820d722250b4eed80c6aa873))
* **uiux:** let the copy-mode sheet leave on the spring ([#3455](https://github.com/s3ntin3l8/mullion-session-manager/issues/3455)) ([5ea83f6](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ea83f607d4002f3b066ecca85b1cc2dcfc2e5f8))
* **uiux:** make sheets and popovers about 15% see-through, with text colours that hold AA on them ([#3471](https://github.com/s3ntin3l8/mullion-session-manager/issues/3471)) ([220c7ff](https://github.com/s3ntin3l8/mullion-session-manager/commit/220c7ff7c7c86553c1ac08b47b2a8ec74b689412))
* **uiux:** mark cross-project child sessions with a "spawned by" link to their coordinator ([#3485](https://github.com/s3ntin3l8/mullion-session-manager/issues/3485)) ([9462ae9](https://github.com/s3ntin3l8/mullion-session-manager/commit/9462ae93ed529ff237c219400c228e9ed1b124c6))
* **uiux:** play PairDeviceDialog's exit when a pairing closes it ([#3474](https://github.com/s3ntin3l8/mullion-session-manager/issues/3474)) ([dc3cf19](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc3cf19ea3d9a0eb6fd1f2731f3e9ac87aec0b79))
* **uiux:** play the exit when a parent closes an overlay ([#3454](https://github.com/s3ntin3l8/mullion-session-manager/issues/3454)) ([2f60620](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f606204e2393e2af61c111a2bdf5c4b978c8bb8))
* **uiux:** the bell lists only open decisions, with informative events grouped ([#3488](https://github.com/s3ntin3l8/mullion-session-manager/issues/3488)) ([db6e25c](https://github.com/s3ntin3l8/mullion-session-manager/commit/db6e25ccce7d6249daa8b9f787fd9eb601bb102f))


### Bug Fixes

* **devices:** an iOS-only Mac host no longer crashes at boot with an empty DEVICE_ADB_PATH ([#3457](https://github.com/s3ntin3l8/mullion-session-manager/issues/3457)) ([e49b69e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e49b69e79f28f379a29301e97fd701d5bd7e93e0))
* **devices:** Settings pane on an iOS-only host no longer shows Android and discovery rows ([#3479](https://github.com/s3ntin3l8/mullion-session-manager/issues/3479)) ([dc34162](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc34162a96a19a405e89fbd97d8473001f153de7))
* **hosts:** a rerun of install.sh must not redeem a pairing code for an already paired agent ([315727c](https://github.com/s3ntin3l8/mullion-session-manager/commit/315727c04759c6f27069fb77a41e56d011709924))
* **hosts:** clearer pairing redeem errors, no code in the install environment ([5dbcd8b](https://github.com/s3ntin3l8/mullion-session-manager/commit/5dbcd8be6c90470d8aef9bf93533b79acbe8a87f))
* **previews:** prune the quick pick's port previews once their service stops ([#3481](https://github.com/s3ntin3l8/mullion-session-manager/issues/3481)) ([20167b0](https://github.com/s3ntin3l8/mullion-session-manager/commit/20167b0bce08447349f2d42ce761ade1f1200177))
* **review-relay:** resolve a remote-placed session's branch on the session's own host ([#3424](https://github.com/s3ntin3l8/mullion-session-manager/issues/3424)) ([a9d8def](https://github.com/s3ntin3l8/mullion-session-manager/commit/a9d8def11f5ca5406eb978265c6fd244b7cea2dc))
* **sessions:** upload a pasted image to a remote-placed session's own checkout ([#3417](https://github.com/s3ntin3l8/mullion-session-manager/issues/3417)) ([c9dd106](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9dd10694c8e9187fe613e27a23955e750a8a543))
* **uiux:** 44px touch floor for browser toolbars and a keyboard-resizable dock height handle ([#3483](https://github.com/s3ntin3l8/mullion-session-manager/issues/3483)) ([b750d1d](https://github.com/s3ntin3l8/mullion-session-manager/commit/b750d1dbee5015896728e414af8e78bb3fa96cb2))
* **uiux:** raise the simulator picker's dark meta contrast; re-add the check tag and baseline for settings-devices-ios-form ([#3487](https://github.com/s3ntin3l8/mullion-session-manager/issues/3487)) ([c8fbd5e](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8fbd5e6bb7da952102471fc8b83d1a83ec1ce29)), closes [#3468](https://github.com/s3ntin3l8/mullion-session-manager/issues/3468)
* **uiux:** sidebar Delete shares the actions row; pane tab text no longer overlaps x and ⋯ ([#3484](https://github.com/s3ntin3l8/mullion-session-manager/issues/3484)) ([389debc](https://github.com/s3ntin3l8/mullion-session-manager/commit/389debc17fe39471bdf2ceb5cd18e5efd84977a9))


### Performance Improvements

* **uiux:** virtualize the sidebar tree on project count, not just session count ([#3497](https://github.com/s3ntin3l8/mullion-session-manager/issues/3497)) ([565e5f3](https://github.com/s3ntin3l8/mullion-session-manager/commit/565e5f3baf87df7579b87eaa96872d85940a3048))

## [0.3.66](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.65...v0.3.66) (2026-11-20)


### Features

* **uiux:** Tasks as a primary mode, with new phone, fold and tablet layouts ([#3021](https://github.com/s3ntin3l8/mullion-session-manager/issues/3021)) ([a5a3e6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a5a3e6eb509617ab65affb2b36fcb09786041a92))


### Bug Fixes

* **sessions:** clear two CodeQL alerts in the session services ([#3412](https://github.com/s3ntin3l8/mullion-session-manager/issues/3412)) ([fae3ee6](https://github.com/s3ntin3l8/mullion-session-manager/commit/fae3ee66afbe71cae1b53ab3a2d66367ac552288))

## [0.3.65](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.64...v0.3.65) (2026-11-19)


### Features

* **devices:** add an iOS Simulator from Settings → Devices ([dc5d405](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc5d405e5e5a13af9b36372ce5a92e06727fbbe7))
* **devices:** add devices.platform and devices.udid ([#3308](https://github.com/s3ntin3l8/mullion-session-manager/issues/3308)) ([c6b2bb1](https://github.com/s3ntin3l8/mullion-session-manager/commit/c6b2bb1a4e0ce5e3d42066c57826a616b26a8b1b))
* **devices:** enable iOS Simulator devices — create, placement and manager wiring ([874bf68](https://github.com/s3ntin3l8/mullion-session-manager/commit/874bf68ca10b179faed11c9e6adbaaa810248591))
* **devices:** gate the iOS Simulator on host capability and add its config ([d5366b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5366b6f6fa7bf5a28bb34990994e737a4265207))
* **devices:** host picker and unreachable state in Settings → Devices ([c40a90c](https://github.com/s3ntin3l8/mullion-session-manager/commit/c40a90c6a4fb5400f0a467e44736af19a1d3d285))
* **devices:** idb companion process and gRPC client for the iOS driver ([d43222c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d43222c7b535715adac86a45d231120b68234c4e))
* **devices:** install system images and accept SDK licences on agent hosts ([92a0cf1](https://github.com/s3ntin3l8/mullion-session-manager/commit/92a0cf195009088239a15b5f96b2c9b366868255))
* **devices:** iOS input profile and platform-aware toolbar in the device panel ([a799f4f](https://github.com/s3ntin3l8/mullion-session-manager/commit/a799f4f704beb5ae06737203a08da7f3f0b12a5c))
* **devices:** iOS Simulator driver — simctl lifecycle, screenshot, logs and clipboard ([b548264](https://github.com/s3ntin3l8/mullion-session-manager/commit/b54826483e37090a792eabec048df0f10de807ce))
* **devices:** iOS Simulator input through idb ([20b2cef](https://github.com/s3ntin3l8/mullion-session-manager/commit/20b2cef4fb7ccda92ef510687326f6ed05586408))
* **devices:** iOS Simulator video through idb ([48bd7bd](https://github.com/s3ntin3l8/mullion-session-manager/commit/48bd7bdb1c1a03c81c08df57bada405c3dd6cfcd))
* **devices:** iOS-aware mullion device verbs — logs, button and platform fields ([038ff4f](https://github.com/s3ntin3l8/mullion-session-manager/commit/038ff4f7d6e0770b4a81439888ee7eac5519f60d))
* **devices:** list and create AVDs on agent hosts ([2637529](https://github.com/s3ntin3l8/mullion-session-manager/commit/2637529dcb85fdff8d55ebb2701f1a56420c3d3c))
* **devices:** list iOS simulators on the primary and agent hosts ([bd7515c](https://github.com/s3ntin3l8/mullion-session-manager/commit/bd7515c9f6e84d112b43b203e4b0331304989eb4))
* **devices:** pair and discover Android phones on agent hosts ([b22c35e](https://github.com/s3ntin3l8/mullion-session-manager/commit/b22c35ea09f81feedb8db511d69d99527ddf12d7))
* **devices:** per-host device kinds endpoint (GET /api/devices/hosts) ([14b803c](https://github.com/s3ntin3l8/mullion-session-manager/commit/14b803cfc9227fdf21925f45481e1ee73357a358))
* **devices:** run devices on agent hosts — route device REST, WebSocket and actions by hostId ([#3291](https://github.com/s3ntin3l8/mullion-session-manager/issues/3291)) ([32f2c40](https://github.com/s3ntin3l8/mullion-session-manager/commit/32f2c40b568c15e98d49d700d738375d33636f67))
* **devices:** serve the device panel socket over the outbound agent channel ([1ff4848](https://github.com/s3ntin3l8/mullion-session-manager/commit/1ff48486105abbdbbe21f2fe4e860b8f0acbcb9b))
* **tasks:** nudge, then fail early, a worker whose turn is in flight but silent ([677dee2](https://github.com/s3ntin3l8/mullion-session-manager/commit/677dee2e2e23546d1175a46d31eb7fece3b6c8fc))
* **tasks:** park a rate-limited worker until the provider reset, capped, for Codex and agy ([#3269](https://github.com/s3ntin3l8/mullion-session-manager/issues/3269)) ([eec6193](https://github.com/s3ntin3l8/mullion-session-manager/commit/eec61936abdd3f267bc22b57d761f2c949e839a6))


### Bug Fixes

* **devices:** forward an agent's device-action and teardown failures instead of answering unreachable ([96a9725](https://github.com/s3ntin3l8/mullion-session-manager/commit/96a9725d276c5b8da0e0f9ff134e03f2a9195523))
* **devices:** recover a remote emulator's port when the spawn response is lost ([a87a924](https://github.com/s3ntin3l8/mullion-session-manager/commit/a87a9247d4a0de4c4e7b2acfabef4bea26726548))
* **hooks:** capture Claude Code rate-limit StopFailure and parse reset time ([#3367](https://github.com/s3ntin3l8/mullion-session-manager/issues/3367)) ([e6a43fa](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6a43faf9cc3a8ad26c7a2398a3b34a3c38c9d84))
* **settings:** a timed-out agent probe no longer reads as "not found on PATH" ([#3362](https://github.com/s3ntin3l8/mullion-session-manager/issues/3362)) ([af21bbc](https://github.com/s3ntin3l8/mullion-session-manager/commit/af21bbc6e72292c2c6e4b86ad1daf0db5b38346c))
* **tasks:** a long task title in the session pane header runs behind the x and … buttons ([824580a](https://github.com/s3ntin3l8/mullion-session-manager/commit/824580a338097b0ec4d7defc4be14259a4a313ad))
* **tasks:** a review rejected for a stale anchor still posts its verdict as the reviewer App ([#3369](https://github.com/s3ntin3l8/mullion-session-manager/issues/3369)) ([23af617](https://github.com/s3ntin3l8/mullion-session-manager/commit/23af6177c2f0468bf9f6134715ddf1744523d88a))
* **tasks:** a worker can declare a red CI check unfixable from its PR, and the park names the check ([#3306](https://github.com/s3ntin3l8/mullion-session-manager/issues/3306)) ([61ffbf4](https://github.com/s3ntin3l8/mullion-session-manager/commit/61ffbf4c364ac2c2132b38f43b1cf8887feace4b))
* **tasks:** clear ciHoldNote wherever needsHumanReason is cleared ([7cab934](https://github.com/s3ntin3l8/mullion-session-manager/commit/7cab9344a20db87e50910d060b37daeb26d5a8e1))
* **tasks:** flag a task whose review is still inconclusive after its automatic re-arm ([3979d6a](https://github.com/s3ntin3l8/mullion-session-manager/commit/3979d6aae3cfdbcd6da555442cb91e5685ea8365))
* **tasks:** flag a worker that never starts a turn as needing a human ([8b96a8f](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b96a8fa96e1588b4cacf4699bfc102be718fe37))
* **tasks:** hold a codex task while Codex's /hooks trust is pending ([59538e1](https://github.com/s3ntin3l8/mullion-session-manager/commit/59538e1c1ea5b4faaf2e33ad89f8f865c9c9fb7b))
* **tasks:** hold a Hermes review while the worktree head is not on the pull request ([#3383](https://github.com/s3ntin3l8/mullion-session-manager/issues/3383)) ([5a93b50](https://github.com/s3ntin3l8/mullion-session-manager/commit/5a93b50c3a94efe0bc39cf1a4e564c89ac2c64ae))
* **tasks:** neutralise issue numbers and mentions in CI-hold PR comments ([cb689c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/cb689c1ecd5a6235a13cf2d1c5650b8075680921))
* **tasks:** re-seed live reject worker when its model mismatches ([a0bd0fa](https://github.com/s3ntin3l8/mullion-session-manager/commit/a0bd0fa16ab91bcb42286e0142d932109074f37f))
* **tasks:** rebase a conflicting PR before dispatching its review ([c98f065](https://github.com/s3ntin3l8/mullion-session-manager/commit/c98f0651117f9b62a2d470b6565e77b36b574001))
* **tasks:** use a failed Hermes run's reply and tell the reviewer its turn budget ([3ad936f](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ad936f861434dce3493c96caf59cdb581697b33))
* **uiux:** project picker dropdown is unreadable in dark mode ([ea0d834](https://github.com/s3ntin3l8/mullion-session-manager/commit/ea0d8342569d6c27ade378ed7cbcc2a26bd52e42))

## [0.3.64](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.63...v0.3.64) (2026-11-17)


### Features

* **hosts:** offer to remove hosts that have been offline for a long time ([6c9c843](https://github.com/s3ntin3l8/mullion-session-manager/commit/6c9c84395359c2a07e731c692087494239d02472))
* **hosts:** pull a project's checkout on any host it lives on, not only the primary one ([b271673](https://github.com/s3ntin3l8/mullion-session-manager/commit/b271673a1ea1d4f9b5403ecd264d5116bb0ff2f4))
* **hosts:** show the session environment an agent host gives its sessions ([120d9db](https://github.com/s3ntin3l8/mullion-session-manager/commit/120d9db80fd8e5624b052937d8ad2830cece1cfb))
* **sessions:** coordinator projects get a read-only, opt-in-respecting view of other projects' sessions and tasks ([4a17593](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a175937b1f31ad5acca4772aac6c3c75b6dcdbc))
* **sessions:** mullion task CLI/MCP list and get ([eab396f](https://github.com/s3ntin3l8/mullion-session-manager/commit/eab396f158bf52e5aca3eb15cc4f28bb7f9fef16))
* **sessions:** mullion task CLI/MCP retry, start, close and archive ([abc3e10](https://github.com/s3ntin3l8/mullion-session-manager/commit/abc3e10e6e41f301b052914c38bfab7ebcd0eaa9))
* **storage:** opt-in cleanup of old agent CLI versions ([2e436a8](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e436a8d3ad172a0b2f0a749e2df473a333ab21f))
* **storage:** opt-in cleanup of unused anonymous Docker volumes ([b6d8eab](https://github.com/s3ntin3l8/mullion-session-manager/commit/b6d8eabfca98d6e029b63274713fc314b07d847b))
* **storage:** opt-in removal of unused Android system images ([c46dc22](https://github.com/s3ntin3l8/mullion-session-manager/commit/c46dc227cc26aa84ec10f4457f9ba24b76d5430b))
* **storage:** report Docker volumes as anonymous and named in the Docker status ([9bf51af](https://github.com/s3ntin3l8/mullion-session-manager/commit/9bf51afa8e9f71c320e53fa0ed649f646e55343f))
* **storage:** tag every "Where the space is" bucket as covered or not covered by cleanup ([51fada4](https://github.com/s3ntin3l8/mullion-session-manager/commit/51fada467895e353975aae3232ca0a7b62bb3dae))
* **tasks:** adopt model prompting-guide advice in worker prompts ([#3146](https://github.com/s3ntin3l8/mullion-session-manager/issues/3146)) ([4eaf8d5](https://github.com/s3ntin3l8/mullion-session-manager/commit/4eaf8d54f2bfd085e5a45cd0d2e5e66204e9a0f7))
* **tasks:** Capability: directive so a task can require a host capability ([1242357](https://github.com/s3ntin3l8/mullion-session-manager/commit/1242357b7a06d6b963f0c4d67e92d80590f2390b))
* **tasks:** carry the delegation clause into follow-up worker rounds ([9ac36f2](https://github.com/s3ntin3l8/mullion-session-manager/commit/9ac36f28df79b71571ed1806cef06aad6e97f295))
* **tasks:** filter the tasks board by host ([ae747b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/ae747b9bb829e8cf2c19cc072e879cd178f24c0e))
* **tasks:** nudge an unattended worker that ends its turn with open work ([#3147](https://github.com/s3ntin3l8/mullion-session-manager/issues/3147)) ([adb89eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/adb89ebec48d8b073571ab41edf59bc4d371fa1f))
* **tasks:** retry re-places onto a matching host when the original is offline ([8504567](https://github.com/s3ntin3l8/mullion-session-manager/commit/8504567915cafb554b47b77df2c0754d54515e17))
* **tasks:** show a worker nudge on the task card ([7829081](https://github.com/s3ntin3l8/mullion-session-manager/commit/78290811aaab55ebb5c8800b8dda4df37c3f65e6))
* **tasks:** show the task's host in the Task Details panel ([c8a897e](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8a897e488b55dcefb63ed6cab79077f876967a9))


### Bug Fixes

* **dock:** stopping a dev server resets its branch selector to the main checkout ([#3231](https://github.com/s3ntin3l8/mullion-session-manager/issues/3231)) ([2b74607](https://github.com/s3ntin3l8/mullion-session-manager/commit/2b74607f59dc0a6ef1126fcff85a9764b648a681))
* **hooks:** agy quota exhaustion is reported as a rate limit ([#3250](https://github.com/s3ntin3l8/mullion-session-manager/issues/3250)) ([105fde4](https://github.com/s3ntin3l8/mullion-session-manager/commit/105fde49a0fcc81f75507e804e11d0f1c974d1c8))
* **hooks:** retry a refused Stop in the forwarder so a restart window does not lose it ([636200d](https://github.com/s3ntin3l8/mullion-session-manager/commit/636200d24c904cc0d7b4568cd36d04fd8dcdb977))
* **hosts:** an agent host re-registers surviving sessions' hook tokens at boot ([5b5bb2d](https://github.com/s3ntin3l8/mullion-session-manager/commit/5b5bb2d44783e0a9ec2eb2e714f7390dfa6245e0))
* **hosts:** an agent whose bind address disappears falls back to loopback instead of crash-looping ([6c2458a](https://github.com/s3ntin3l8/mullion-session-manager/commit/6c2458aa4a6103e9d56ae4a39c4297b29084cc26))
* **hosts:** deleting a host leaves its id in projects' hostCwds ([ce22ae8](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce22ae8c3119ce9acdfeaa9ea05dc8d381a50fbe))
* **hosts:** explain leak rotation and a rejected bootstrap token ([3d0da41](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d0da41a81e3c2e79f69537f5f02a76134300b33))
* **hosts:** recover SDK environment variables from the user shell for agent-host sessions ([ea1c34e](https://github.com/s3ntin3l8/mullion-session-manager/commit/ea1c34eb9d2e2d1b0ca3549d4e939dc0b209f3b0))
* **hosts:** refuse an agent update while Task Master workers run on that host unless forced ([3da1097](https://github.com/s3ntin3l8/mullion-session-manager/commit/3da10977f81568d406416b3769cbd7564da3f876))
* **hosts:** rotating a host token says the agent is locked out when it isn't ([2f52c24](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f52c242e89000413b5e2ba790a4c5b713003567))
* **hosts:** xcode capability must prove the toolchain is ready, not just that simctl resolves ([7e17149](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e1714913d9f5a9f7eaf3fa33a3b1ff8c5ca9197))
* **sessions:** real output arriving during a redraw-nudge window is never stored in scrollback ([4f804dc](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f804dc06318b10b243c845df2ace93a8ad30c94))
* **sessions:** record the model a command already names, not the install default ([#3263](https://github.com/s3ntin3l8/mullion-session-manager/issues/3263)) ([1727f46](https://github.com/s3ntin3l8/mullion-session-manager/commit/1727f467b3408fecea00e271238faacd34b1a22d))
* **sessions:** wait_for_output can still match the prompt's redrawn echo ([bf289d0](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf289d068d25c061e93a76e90431eb6f3531e0b5))
* **sessions:** wait_for_output returns repaint noise — match and return text from a rendered view ([999ecd1](https://github.com/s3ntin3l8/mullion-session-manager/commit/999ecd14a338b827ddc10061ea400c3cbc9736fa))
* **storage:** compact Mullion's own SQLite database after the retention sweep ([3adf43e](https://github.com/s3ntin3l8/mullion-session-manager/commit/3adf43ea70aa8b22f5d830acb9c615c49accdad3))
* **tasks:** a failed fetch at claim must not silently cut a task's worktree from a stale base ([247066c](https://github.com/s3ntin3l8/mullion-session-manager/commit/247066cea59bda2b4bd2e51d43a9c0817774fb22))
* **tasks:** a re-armed Hermes review reuses its session and repeats an unparseable reply ([7159c6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/7159c6e82630ed73b3ddf5064bdf019120b65c14))
* **tasks:** a re-seeded or rebase worker keeps the task's model ([#3241](https://github.com/s3ntin3l8/mullion-session-manager/issues/3241)) ([31b000f](https://github.com/s3ntin3l8/mullion-session-manager/commit/31b000f317634e7939a9f814158562a8a07eaf4e))
* **tasks:** clean up a failed task's worktree with the worker host's project path ([0dc4cc9](https://github.com/s3ntin3l8/mullion-session-manager/commit/0dc4cc951d2d23e668cc13c27c11eddc5cf307cd))
* **tasks:** keep GitHub's workflow-permission refusal instead of blaming the host agent ([#3247](https://github.com/s3ntin3l8/mullion-session-manager/issues/3247)) ([5f535c8](https://github.com/s3ntin3l8/mullion-session-manager/commit/5f535c8ac552037a747be4fc849efdf51814b689)), closes [#3236](https://github.com/s3ntin3l8/mullion-session-manager/issues/3236)
* **tasks:** keep the worker's scrollback tail when a task fails on its budget ([9fac2a7](https://github.com/s3ntin3l8/mullion-session-manager/commit/9fac2a7241d9ebbab9f4901440bfb64a0cc29f22))
* **tasks:** nudge a no-commit worker stuck behind a background shell job ([b337099](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3370997220b70eb8d63753ce5a7f85be0275eb2))
* **tasks:** retry resumes the worktree on the worker's host, not the project's ([a647366](https://github.com/s3ntin3l8/mullion-session-manager/commit/a647366343cf7fa7cec9b433c331c58a4cde8441))
* **tasks:** say why a zero-commit worker behind a shell tail hit the budget ([#3148](https://github.com/s3ntin3l8/mullion-session-manager/issues/3148)) ([3a1689b](https://github.com/s3ntin3l8/mullion-session-manager/commit/3a1689b5a5e7d473dfe349dea0c2b4c116b20a06))
* **tasks:** show rate-limit parks on the card, the issue and the timeline ([#3198](https://github.com/s3ntin3l8/mullion-session-manager/issues/3198)) ([aa910e1](https://github.com/s3ntin3l8/mullion-session-manager/commit/aa910e1ddad701ee62a3e7762ba29fe9da15d15c))
* **tasks:** use agentTurnInFlight instead of a 5 s tolerance in the continuation nudge ([33d2b5f](https://github.com/s3ntin3l8/mullion-session-manager/commit/33d2b5f180f5c16586a0d980000f0f130fbef545))
* **uiux:** give the remaining Refresh and Retry controls a busy state ([c3f93eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3f93eb4ed465cd57e37718381fea0e3d4763edb))
* **uiux:** hide removed hosts from the launcher's host picker ([#3172](https://github.com/s3ntin3l8/mullion-session-manager/issues/3172)) ([2550c08](https://github.com/s3ntin3l8/mullion-session-manager/commit/2550c086a84c1bef8573032e0497ebf51d6fb2c3))
* **uiux:** make Abandon/Delete reachable from the sidebar task detail ([f06cecf](https://github.com/s3ntin3l8/mullion-session-manager/commit/f06cecfaf8ea6d0780db43c0901da873e7114d51))
* **uiux:** show a busy state on the GitHub sidebar Refresh button ([#3125](https://github.com/s3ntin3l8/mullion-session-manager/issues/3125)) ([a63f535](https://github.com/s3ntin3l8/mullion-session-manager/commit/a63f53544f7b094a268afed4dc313f5e7cf3841e))
* **uiux:** tasks sidebar open shows a double vertical scrollbar ([2862a65](https://github.com/s3ntin3l8/mullion-session-manager/commit/2862a651af23ccda3730c73199f5a3686b774628))

## [0.3.63](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.62...v0.3.63) (2026-11-16)


### Features

* **dock:** let an agent session list, start and stop its project's dock controls ([#3052](https://github.com/s3ntin3l8/mullion-session-manager/issues/3052)) ([573e786](https://github.com/s3ntin3l8/mullion-session-manager/commit/573e786086dd801dd37c9a3d8f057639a5a81b0f))
* **dock:** let an agent session read and edit its project's dock config ([#3067](https://github.com/s3ntin3l8/mullion-session-manager/issues/3067)) ([0e0824f](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e0824f604db9b07c5f285ebbfc7b062a798a6c8))
* **dock:** let an agent session read dock logs and switch a control's branch ([#3064](https://github.com/s3ntin3l8/mullion-session-manager/issues/3064)) ([37d618f](https://github.com/s3ntin3l8/mullion-session-manager/commit/37d618f7cff5a9fdb2a5c63d05cec7e80b889e46))
* **github:** show sub-issues and parent in the issue detail sidebar ([#3116](https://github.com/s3ntin3l8/mullion-session-manager/issues/3116)) ([437ebbd](https://github.com/s3ntin3l8/mullion-session-manager/commit/437ebbdb5832752647b93f8881ac39b0cfd31c47))
* **hosts:** flag legacy agents that cannot be reached off-LAN ([#3079](https://github.com/s3ntin3l8/mullion-session-manager/issues/3079)) ([2382354](https://github.com/s3ntin3l8/mullion-session-manager/commit/2382354ac26a47f9abc07eebd819a23fe3452271)), closes [#2969](https://github.com/s3ntin3l8/mullion-session-manager/issues/2969)
* **hosts:** let an operator clear a host's address once it has a machine identity ([#3092](https://github.com/s3ntin3l8/mullion-session-manager/issues/3092)) ([c4918c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/c4918c389e315eaeefdd48df141f07701fbbfaaf)), closes [#3091](https://github.com/s3ntin3l8/mullion-session-manager/issues/3091)
* **hosts:** opt-in to allow Tailscale 100.64.0.0/10 host URLs ([#3000](https://github.com/s3ntin3l8/mullion-session-manager/issues/3000)) ([ec264e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/ec264e312cbf02454e96a859a3396e7c3870e69f)), closes [#2970](https://github.com/s3ntin3l8/mullion-session-manager/issues/2970)
* **projects:** Add project folder picker works for remote hosts ([6cb9a19](https://github.com/s3ntin3l8/mullion-session-manager/commit/6cb9a19b037970070256ef2d17c93af858014735))
* **storage:** opt-in cleanup of Trash, the npx cache, gh and Claude CLI caches ([#3093](https://github.com/s3ntin3l8/mullion-session-manager/issues/3093)) ([c543ca8](https://github.com/s3ntin3l8/mullion-session-manager/commit/c543ca82c3726b6729a3cd5dbcdc48daa4ff432a))
* **tasks:** dismiss a blocking code-scanning alert from the task, with an audit line ([46e2561](https://github.com/s3ntin3l8/mullion-session-manager/commit/46e25614da5420b1595408dd4fea1c7dc140db87))
* **tasks:** show a blocking code-scanning alert's rule, code and past dismissals on the task ([155233e](https://github.com/s3ntin3l8/mullion-session-manager/commit/155233efd0ebc5ca29d888e19034a9b555bff5dd))


### Bug Fixes

* **deploy:** give the server a command line that `pkill -f "dist/server.js"` does not match ([3d3a1fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d3a1fd03093939b948571be568dc832b08c90c0))
* **hosts:** dedupe remote git-status/git-diff reads on the primary ([#2992](https://github.com/s3ntin3l8/mullion-session-manager/issues/2992)) ([3bd617c](https://github.com/s3ntin3l8/mullion-session-manager/commit/3bd617cf93de84ba282857bf57191d397c48a791))
* **hosts:** skip offline hosts in git batch polling ([#2994](https://github.com/s3ntin3l8/mullion-session-manager/issues/2994)) ([716bd30](https://github.com/s3ntin3l8/mullion-session-manager/commit/716bd30ce7246249813c1e023d769bcd2b8ed169))
* **scaffold:** bwrap --die-with-parent leaves the inner process alive on ubuntu-26.04 ([49ad417](https://github.com/s3ntin3l8/mullion-session-manager/commit/49ad41769547092c88eb788ccd87b103174c1382))
* **sessions:** poll exited sessions' git state on the slow cadence ([#2993](https://github.com/s3ntin3l8/mullion-session-manager/issues/2993)) ([5111081](https://github.com/s3ntin3l8/mullion-session-manager/commit/511108144271864d2f40179080234a1461503b9a))
* **storage:** stop leaking per-session files and test temp dirs ([#3094](https://github.com/s3ntin3l8/mullion-session-manager/issues/3094)) ([7f07076](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f07076969af4ba4eb5e9179e6f5db0491ba7efc))
* **tasks:** don't fail a zero-commit worker waiting on a long background shell job ([#3105](https://github.com/s3ntin3l8/mullion-session-manager/issues/3105)) ([99a8e73](https://github.com/s3ntin3l8/mullion-session-manager/commit/99a8e730b1ff4a26b95c633a7e8fb0c369419655))
* **tasks:** ignore directive lines inside fenced code blocks in an issue body ([e53a7c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/e53a7c7a1aa699bb47bd324547f7b3429dae1b9f))
* **tasks:** re-upload coverage when a non-Actions status stays pending after green CI ([5fcdef6](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fcdef6d395282a43657b5a84be345dde867978a))
* **tasks:** Retry resets a failed task with no branch to Ready ([#3080](https://github.com/s3ntin3l8/mullion-session-manager/issues/3080)) ([e9b0979](https://github.com/s3ntin3l8/mullion-session-manager/commit/e9b09796052cf254f36d75cc18830412f67eb117))
* **tasks:** say which review thread blocks a done task's merge, including code-scanning alerts ([fbe9a3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbe9a3a40e505c41851b436a318a012cabdb9367))
* **tasks:** tidy the task sidebar's agent and model editor ([#2984](https://github.com/s3ntin3l8/mullion-session-manager/issues/2984)) ([ce45134](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce45134871c2673e800d81367f4a488ead4c8701))
* **uiux:** approve a held workflow change from the sidebar task detail ([#3100](https://github.com/s3ntin3l8/mullion-session-manager/issues/3100)) ([d885763](https://github.com/s3ntin3l8/mullion-session-manager/commit/d885763c22c045ac35f22982e5f3fc2322d35824))
* **uiux:** put Archive beside Retry in the task actions ([#3120](https://github.com/s3ntin3l8/mullion-session-manager/issues/3120)) ([fbce129](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbce1299ff5fd5a0d69b16ba8bc3aea587ab7f42))
* **uiux:** reopening the Tasks sidebar lands on the list, not a stale detail ([#2986](https://github.com/s3ntin3l8/mullion-session-manager/issues/2986)) ([7fc6b4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/7fc6b4aead33f272c9c56182b3822398c44e3d02))
* **windows:** hide child consoles and cache the AUTO base ref ([#2990](https://github.com/s3ntin3l8/mullion-session-manager/issues/2990)) ([888e1ca](https://github.com/s3ntin3l8/mullion-session-manager/commit/888e1ca9120e8b5b4c901636675dee777b68c6a6))

## [0.3.62](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.61...v0.3.62) (2026-11-11)


### Features

* **github:** approve held release-PR workflow runs ([#2951](https://github.com/s3ntin3l8/mullion-session-manager/issues/2951)) ([84bb1d2](https://github.com/s3ntin3l8/mullion-session-manager/commit/84bb1d21fc8cabdfa8eb44170537e0fd9f592291))
* **projects:** Add project modal fills the path from the base project folder and the project name ([0deed6b](https://github.com/s3ntin3l8/mullion-session-manager/commit/0deed6b02905028514935315d82ff28d029de2f9))
* **uiux:** boxed GitHub and task detail sections (option B) ([#2959](https://github.com/s3ntin3l8/mullion-session-manager/issues/2959)) ([d132a31](https://github.com/s3ntin3l8/mullion-session-manager/commit/d132a315092293b752c519039db2cc5d620e096d))
* **uiux:** sidebar history stack and in-sidebar GitHub links ([#2927](https://github.com/s3ntin3l8/mullion-session-manager/issues/2927)) ([d091faf](https://github.com/s3ntin3l8/mullion-session-manager/commit/d091fafdc67c48762e1db6101c721ef33fb88073))


### Bug Fixes

* **browser:** return screenshots as MCP image content ([#2965](https://github.com/s3ntin3l8/mullion-session-manager/issues/2965)) ([94eb10e](https://github.com/s3ntin3l8/mullion-session-manager/commit/94eb10e594e6221e0c91044137dbd1a0c73c9401))
* **deps:** resolve minimatch 11 in both lockfiles (GHSA-g3hv-75wg-m249) ([#2911](https://github.com/s3ntin3l8/mullion-session-manager/issues/2911)) ([d73ed96](https://github.com/s3ntin3l8/mullion-session-manager/commit/d73ed968ee330e902dd43ac7e73dd9fe4be3e115))
* **git:** Pull reports an orphaned lock file as stale-lock with its path and age ([#2968](https://github.com/s3ntin3l8/mullion-session-manager/issues/2968)) ([ca982cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca982ccbe37535f459c1796c93606337665e0e10))
* **hooks:** accept a string codex_error_info ([#2941](https://github.com/s3ntin3l8/mullion-session-manager/issues/2941)) ([4186e31](https://github.com/s3ntin3l8/mullion-session-manager/commit/4186e31cc4b80d1e98278e7b7717d1d35d18b68d))
* **hooks:** install with npm ci in the session-start hook ([#2966](https://github.com/s3ntin3l8/mullion-session-manager/issues/2966)) ([4ea8ff2](https://github.com/s3ntin3l8/mullion-session-manager/commit/4ea8ff2dbcb34a2983f2efa2564a67f70c7d72a1))
* **hooks:** replay a codex completion the restart dropped ([#2955](https://github.com/s3ntin3l8/mullion-session-manager/issues/2955)) ([acd4ed9](https://github.com/s3ntin3l8/mullion-session-manager/commit/acd4ed926c23acca143b40bfe75de521372fc97e)), closes [#2939](https://github.com/s3ntin3l8/mullion-session-manager/issues/2939)
* **hosts:** accept Windows drive paths for per-host checkouts ([#2936](https://github.com/s3ntin3l8/mullion-session-manager/issues/2936)) ([738d4b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/738d4b99901532fda418690d2c6412d3e78c2523))
* **hosts:** compare Windows host paths case- and separator-insensitively ([#2957](https://github.com/s3ntin3l8/mullion-session-manager/issues/2957)) ([88a28ab](https://github.com/s3ntin3l8/mullion-session-manager/commit/88a28aba266b3ba5f620041783c61065e223f16e))
* **hosts:** fill a manually registered host's platform from its capacity report ([#2954](https://github.com/s3ntin3l8/mullion-session-manager/issues/2954)) ([ae88210](https://github.com/s3ntin3l8/mullion-session-manager/commit/ae88210844877f0dd5c0c7e5ba03f4e57e92d9df))
* **hosts:** hold a task when the host protocol was never read ([#2942](https://github.com/s3ntin3l8/mullion-session-manager/issues/2942)) ([1e3e96d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e3e96de8b10c6922fbfb804c8a23acc9443bd78))
* **hosts:** name-match a project whose own path is a Windows drive path ([19e56a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/19e56a3c00e54b4cd33879fc694f04c6f77c1bd2))
* **projects:** Add project modal's Browse… button does nothing; add a real folder picker ([3a0ee3d](https://github.com/s3ntin3l8/mullion-session-manager/commit/3a0ee3d0c838073738f6a49b8203651a1b84c629))
* **scaffold:** a deliberate CLAUDE.md drop does not block reduction ([#2946](https://github.com/s3ntin3l8/mullion-session-manager/issues/2946)) ([1e05e63](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e05e63b21d4b6a0c7eaa9cec9e51dec83af3327))
* **scaffold:** check cited paths against the generation worktree ([#2943](https://github.com/s3ntin3l8/mullion-session-manager/issues/2943)) ([497298a](https://github.com/s3ntin3l8/mullion-session-manager/commit/497298aebd8a75c3d9b5a54821513e6c782b527f))
* **scaffold:** keep a repo commands table through restructure ([#2949](https://github.com/s3ntin3l8/mullion-session-manager/issues/2949)) ([a437e9d](https://github.com/s3ntin3l8/mullion-session-manager/commit/a437e9da0eb36ed6cd1e72f2697f513e35a41e05))
* **sessions:** re-adopt task sessions after a restart ([#2945](https://github.com/s3ntin3l8/mullion-session-manager/issues/2945)) ([633aa3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/633aa3e6ee17656d4dc04c6522e3edd3300e12f2))
* **tasks:** a merged task owes no review post, so the 24h give-up cannot hold it ([#2909](https://github.com/s3ntin3l8/mullion-session-manager/issues/2909)) ([c9e55da](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9e55dacfad70ecbc2569a6b3cb0312e4673f323))
* **tasks:** card meta row wraps instead of overflowing at narrow board widths ([#2925](https://github.com/s3ntin3l8/mullion-session-manager/issues/2925)) ([ea7b9c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/ea7b9c38465c766815decfdafdc681cd95c6e1f0)), closes [#2917](https://github.com/s3ntin3l8/mullion-session-manager/issues/2917)
* **tasks:** do not budget-fail a worker inside rate-limit grace ([#2948](https://github.com/s3ntin3l8/mullion-session-manager/issues/2948)) ([d5d39fa](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5d39fa8cfb99884eaa4194c5d7f506094efdee0))
* **tasks:** epic filter counts the epic's sub-issues and hides closed epics ([#2952](https://github.com/s3ntin3l8/mullion-session-manager/issues/2952)) ([95289ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/95289ec7416eac93df06f79554a2016d9a30a47c)), closes [#2919](https://github.com/s3ntin3l8/mullion-session-manager/issues/2919)
* **tasks:** finish the reviewRunState lift and guard the Hermes chip on reviewSessionId ([#2950](https://github.com/s3ntin3l8/mullion-session-manager/issues/2950)) ([8b3f07d](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b3f07d06bfa2b0a636e1f1473d4b5cabfbab11f))
* **tasks:** park a rate-limited task until the provider reset ([#2960](https://github.com/s3ntin3l8/mullion-session-manager/issues/2960)) ([ce7dc6a](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce7dc6ae426c7d66a81a2c29491bd9cf8472e55b)), closes [#2940](https://github.com/s3ntin3l8/mullion-session-manager/issues/2940)
* **tasks:** queue a retry at capacity instead of refusing it ([#2937](https://github.com/s3ntin3l8/mullion-session-manager/issues/2937)) ([62d01eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/62d01eb56aa6684cab41de3ba24259b8b69fd240))
* **tasks:** restore agent and model overrides in the task sidebar ([#2964](https://github.com/s3ntin3l8/mullion-session-manager/issues/2964)) ([4739b49](https://github.com/s3ntin3l8/mullion-session-manager/commit/4739b497c5036f640b52daed51a893f7f7c0642b))
* **tasks:** show the external (Hermes) reviewer in the task Review section ([#2924](https://github.com/s3ntin3l8/mullion-session-manager/issues/2924)) ([feb9eda](https://github.com/s3ntin3l8/mullion-session-manager/commit/feb9edaba6d39422d997b1e536e3c168aa9db346)), closes [#2916](https://github.com/s3ntin3l8/mullion-session-manager/issues/2916)
* **uiux:** land review follow-ups for the sidebar polish and card overflow PRs ([#2947](https://github.com/s3ntin3l8/mullion-session-manager/issues/2947)) ([49568c4](https://github.com/s3ntin3l8/mullion-session-manager/commit/49568c4e077f509a3bb1a7b48cc40c9267b99c97))
* **uiux:** sidebar polish — tooltip, section spacing, timeline toolbar ([#2926](https://github.com/s3ntin3l8/mullion-session-manager/issues/2926)) ([4855f12](https://github.com/s3ntin3l8/mullion-session-manager/commit/4855f124b1ddc3927f7937b967838810f5180eb1)), closes [#2915](https://github.com/s3ntin3l8/mullion-session-manager/issues/2915)

## [0.3.61](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.60...v0.3.61) (2026-11-10)


### Features

* **tasks:** ad-hoc sessions strip, phone and tablet board, and board docs ([#2871](https://github.com/s3ntin3l8/mullion-session-manager/issues/2871)) ([6eec446](https://github.com/s3ntin3l8/mullion-session-manager/commit/6eec446810bdd31d09fd9c1a24282fd9afd4534b))
* **tasks:** board filter bar with project picker, quick views, Filter and Display menus and a facets panel ([#2863](https://github.com/s3ntin3l8/mullion-session-manager/issues/2863)) ([77101a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/77101a0e0218ddb7e6d0194d6a1be96ac1dad11b))
* **tasks:** board project picker can follow the sidebar's project ([#2867](https://github.com/s3ntin3l8/mullion-session-manager/issues/2867)) ([fc39578](https://github.com/s3ntin3l8/mullion-session-manager/commit/fc39578a48590828df8b0b311bd0df26620aefca))
* **tasks:** board project picker follows the phone navigator's project ([#2885](https://github.com/s3ntin3l8/mullion-session-manager/issues/2885)) ([83899f5](https://github.com/s3ntin3l8/mullion-session-manager/commit/83899f598383f998097ec92da31ca75e8048a126))
* **tasks:** compact cards, blocked stacks, Claimed folded into In progress and epic swimlanes ([#2870](https://github.com/s3ntin3l8/mullion-session-manager/issues/2870)) ([e6f9392](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6f939287a073ba36af5db81df7f9f0405ee4e29))
* **tasks:** Tasks sidebar detail mode, status first, with shared task selection ([#2872](https://github.com/s3ntin3l8/mullion-session-manager/issues/2872)) ([bb78c3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/bb78c3aa42ff096516a0201b5efb4a7a8d45e719))
* **uiux:** timeline filter presets and a grouped kind popover ([#2861](https://github.com/s3ntin3l8/mullion-session-manager/issues/2861)) ([5facd7c](https://github.com/s3ntin3l8/mullion-session-manager/commit/5facd7cf06ed6bcbd16f3b5a0ecf0dd5d6bd1d00))


### Bug Fixes

* **devices:** return use_device/device_action screenshots as MCP image content, downscaled by default ([#2898](https://github.com/s3ntin3l8/mullion-session-manager/issues/2898)) ([0672c5c](https://github.com/s3ntin3l8/mullion-session-manager/commit/0672c5cee8eb571fd338eb8dd6547f132ace46a2))
* **github:** the Fix-in-session prompt covers a merge conflict with the base ([#2876](https://github.com/s3ntin3l8/mullion-session-manager/issues/2876)) ([b8df241](https://github.com/s3ntin3l8/mullion-session-manager/commit/b8df2414c5257e6d5dccc93da51907fdb81d25c1))
* **git:** pull no longer fails on index.lock contention ([#2836](https://github.com/s3ntin3l8/mullion-session-manager/issues/2836)) ([8bfbc15](https://github.com/s3ntin3l8/mullion-session-manager/commit/8bfbc15d364e80ac5efbcdf5b6e279b1e8bb89cd))
* **tasks:** a failed terminate cannot hold a rebase retry, and the rapid-exit gate is pinned ([205c682](https://github.com/s3ntin3l8/mullion-session-manager/commit/205c682f22d8c1c90b6998f10daeb05285beccfb))
* **tasks:** a late-findings ingest that keeps failing is retried on an interval instead of dropped ([20c56b3](https://github.com/s3ntin3l8/mullion-session-manager/commit/20c56b3b38edfe91e47fe9c62d2925f266147d65))
* **tasks:** a mid-loop turn end or a recovered API error is not a rebase worker that finished ([202b3ac](https://github.com/s3ntin3l8/mullion-session-manager/commit/202b3acb465ae95a9e0081e905ce779ec85526c5))
* **tasks:** an approving review that never posted keeps holding auto-approve whatever other reason the task carries ([4f74c5f](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f74c5fb6a72938b5083f962943b34fbe220701e))
* **tasks:** approve resyncs a worktree left stale by an outside rebase instead of refusing as uncommitted ([39e60a4](https://github.com/s3ntin3l8/mullion-session-manager/commit/39e60a437e4801e5e95b5fa746db36d85e3f38bf))
* **tasks:** contain a throwing late-findings ingest and pin its tests ([eecad4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/eecad4bbddeba316de15690d41216634b93cd914))
* **tasks:** demote a ready task to backlog when its issue gains Manual: true ([#2834](https://github.com/s3ntin3l8/mullion-session-manager/issues/2834)) ([ee46436](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee464369b23c37d1942092d3906516be1278ee7d))
* **tasks:** don't let a workflow run GitHub lost block auto-approve forever ([#2868](https://github.com/s3ntin3l8/mullion-session-manager/issues/2868)) ([29de719](https://github.com/s3ntin3l8/mullion-session-manager/commit/29de719ee27567454b185f9729cc4fce4aad035f))
* **tasks:** every merge-recording path clears review-post-failed and the detail view guard is tested ([04bf3c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/04bf3c255f790bd9a039419bb4452274128e682a))
* **tasks:** flag an approved task whose PR closed unmerged, and re-poll for hand-merges ([#2878](https://github.com/s3ntin3l8/mullion-session-manager/issues/2878)) ([27430ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/27430ae6885a652fae15cb2419ad6ab51312ffd6))
* **tasks:** keep the issue open from approval until the PR merges ([#2866](https://github.com/s3ntin3l8/mullion-session-manager/issues/2866)) ([08fd575](https://github.com/s3ntin3l8/mullion-session-manager/commit/08fd575322410c83bd3773d64ea3d1dccdfa9c8f))
* **tasks:** one merge-set helper clears the review-post marker on every merge path ([aed47fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/aed47fbf0c3ee08139e2e95f2b8d3549db9b341d))
* **tasks:** rerun the workflow run that owns a red check ([#2869](https://github.com/s3ntin3l8/mullion-session-manager/issues/2869)) ([5ab46bb](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ab46bbc272ba508265dd835e7fe6f3a63911eeb))
* **tasks:** stop returning the worker for the same red CI head ([#2859](https://github.com/s3ntin3l8/mullion-session-manager/issues/2859)) ([caa151b](https://github.com/s3ntin3l8/mullion-session-manager/commit/caa151bc4bd6bdc33bed854cbddf4271c9c59e62))
* **tasks:** sweep task sessions that no task links to ([#2813](https://github.com/s3ntin3l8/mullion-session-manager/issues/2813)) ([5d84937](https://github.com/s3ntin3l8/mullion-session-manager/commit/5d849372017f95becfe5990f72ba68286d0fcc46)), closes [#2804](https://github.com/s3ntin3l8/mullion-session-manager/issues/2804)
* **tasks:** the 24h review-post give-up holds only a review that never posted ([d57b699](https://github.com/s3ntin3l8/mullion-session-manager/commit/d57b6994c8217a124a99ec88d9e25a2daee8dab6))
* **terminal:** a new session answers its startup color query from the creating dashboard's palette ([#2862](https://github.com/s3ntin3l8/mullion-session-manager/issues/2862)) ([d7d7746](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7d7746f05c101eba9d8906af8a86377f6361199))
* **terminal:** a session on a remote host answers its startup color query from the creating dashboard's palette ([#2879](https://github.com/s3ntin3l8/mullion-session-manager/issues/2879)) ([ffc275a](https://github.com/s3ntin3l8/mullion-session-manager/commit/ffc275abcdd1cac32895b3a7b27d4215e3e3fbc1))
* **uiux:** task cards no longer nest interactive controls in a role=button, and the board sits in a Tasks region ([#2887](https://github.com/s3ntin3l8/mullion-session-manager/issues/2887)) ([50721b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/50721b6232a4f004a2ab1eab0f8fbddec236a37d))

## [0.3.60](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.59...v0.3.60) (2026-11-09)


### Features

* **tasks:** workers file an issue for what they skip, and the reviewer enforces it ([#2731](https://github.com/s3ntin3l8/mullion-session-manager/issues/2731)) ([202f29b](https://github.com/s3ntin3l8/mullion-session-manager/commit/202f29b978d11ed05bf9448b309e21ccd66d4140)), closes [#2724](https://github.com/s3ntin3l8/mullion-session-manager/issues/2724)


### Bug Fixes

* **browser:** forgetProject also waits for an open that is parked on a closing target ([30147a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/30147a0ecf4e9095d70951c2e8832283f3806f4a))
* **browser:** forgetProject waits for a browser that is still opening ([91e2590](https://github.com/s3ntin3l8/mullion-session-manager/commit/91e259076e527a38f848be6a1346788661056ee9))
* **browser:** project merge deletes the browser files, and the removal guard and its tests are real ([#2733](https://github.com/s3ntin3l8/mullion-session-manager/issues/2733)) ([6aba4c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/6aba4c1cc35993fe09e60081e60f3975f6eff404)), closes [#2725](https://github.com/s3ntin3l8/mullion-session-manager/issues/2725)
* **hosts:** one unknown-outcome message everywhere, and every remote mutation surfaces it ([#2730](https://github.com/s3ntin3l8/mullion-session-manager/issues/2730)) ([35e35af](https://github.com/s3ntin3l8/mullion-session-manager/commit/35e35af6b9032dd21a366a6c9153555e24cd3db5)), closes [#2723](https://github.com/s3ntin3l8/mullion-session-manager/issues/2723)
* **hosts:** ping no longer throws on a blocked URL, preview websockets get their own budget, and the preview tests are tightened ([#2728](https://github.com/s3ntin3l8/mullion-session-manager/issues/2728)) ([65b1f8e](https://github.com/s3ntin3l8/mullion-session-manager/commit/65b1f8e76c15cf8aab9b3e8a39f9d4ac7ed4418a)), closes [#2722](https://github.com/s3ntin3l8/mullion-session-manager/issues/2722)
* **hosts:** the unreachable-host throttle drops removed hosts and its call sites are tested ([e3215df](https://github.com/s3ntin3l8/mullion-session-manager/commit/e3215dff31ab275028f83aa6755a444e58beedae))
* **hosts:** throttle repeated unreachable-host warnings ([358e2c5](https://github.com/s3ntin3l8/mullion-session-manager/commit/358e2c5d2855811aa95c514ba1124cc1f3ae3386))
* **skills:** map the remaining remote-host modules in the review references ([a095f20](https://github.com/s3ntin3l8/mullion-session-manager/commit/a095f2082c5478224903476ac5e70bf6ecd7173d))
* **skills:** point the review references at the modules the remote-host-client and settings splits moved into ([894ed67](https://github.com/s3ntin3l8/mullion-session-manager/commit/894ed67c67d3e149440da841543ff3bf6dc0fd27))
* **skills:** point the review references at the modules the task code moved into ([00fd84f](https://github.com/s3ntin3l8/mullion-session-manager/commit/00fd84f61762b7faeeb9beea50baf8d6305168da))
* **tasks:** a human re-review of a concluded round gets a distinct round heading ([2382480](https://github.com/s3ntin3l8/mullion-session-manager/commit/23824802cd0abdd5907359adac5fddda21431ad5))
* **tasks:** a retried review post uses the reviewed head and records its backoff once ([83f075f](https://github.com/s3ntin3l8/mullion-session-manager/commit/83f075f3b6fe3668c6506835b8d2c5ab81a6009e))
* **tasks:** a worker that exits within seconds must not spend a rebase attempt or complete a suggestions round ([b4849d6](https://github.com/s3ntin3l8/mullion-session-manager/commit/b4849d664a5f8ba11a924a7b6f73154f71830ea9))
* **tasks:** an adopted seed is not typed again without evidence it was lost ([#2736](https://github.com/s3ntin3l8/mullion-session-manager/issues/2736)) ([c82d1c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/c82d1c285f2a930d2956225a391645104bd813fa)), closes [#2726](https://github.com/s3ntin3l8/mullion-session-manager/issues/2726)
* **tasks:** an unparseable late findings file leaves the review inconclusive and is read once ([767c4a1](https://github.com/s3ntin3l8/mullion-session-manager/commit/767c4a105b53d7dca23d2e8701b9485be4cf4e31))
* **tasks:** auto-rebase ends the previous worker instead of orphaning it ([#2805](https://github.com/s3ntin3l8/mullion-session-manager/issues/2805)) ([cb7effa](https://github.com/s3ntin3l8/mullion-session-manager/commit/cb7effa1b3f1f426c5f124fee4d821c5351bdbba))
* **tasks:** flag rebase-exhausted and thread-blocked merges as needing a human ([#2760](https://github.com/s3ntin3l8/mullion-session-manager/issues/2760)) ([3efef3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/3efef3a1fdb602b7406d2ad6b05902bb1222df44))
* **tasks:** hold auto-approve and merge when an approving review post fails permanently ([2a84cf9](https://github.com/s3ntin3l8/mullion-session-manager/commit/2a84cf95d6f9844d092d37403923beab05907587))
* **tasks:** hold auto-rebase while a worker round or a review post is in flight ([5f85f81](https://github.com/s3ntin3l8/mullion-session-manager/commit/5f85f81db3c2c28795e076f9977e7a267651ab03))
* **tasks:** no reviewer is spawned during the backoff after a rapid-exit rebase abort ([c7d6279](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7d627904f2398fded49dd418e739a4a1f9e7515))
* **tasks:** number re-armed review rounds distinctly in the stored findings ([b971f5f](https://github.com/s3ntin3l8/mullion-session-manager/commit/b971f5f597bf606bdcec2c28ebfeefd96e50a179))
* **tasks:** rapid-exit judgement covers the rebase path and Hermes dispatch and stops holding after exhaustion ([2d6f8eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/2d6f8eb71f8d53dcf4d537f470e098b5b5998a68))
* **tasks:** re-read a late findings file after an inconclusive review ingest ([ee627f2](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee627f26520938c950edb4f7a4d97c45dd9a3c33))
* **tasks:** refund an auto-rebase attempt that landed a mergeable head main then outran ([9f49363](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f49363bcb2c36a59de0819cf5955fcb74fb0314))
* **tasks:** repair the re-armed-round test after the review-post retry landed ([#2764](https://github.com/s3ntin3l8/mullion-session-manager/issues/2764)) ([a234c6b](https://github.com/s3ntin3l8/mullion-session-manager/commit/a234c6b854904de00bd705da623a158b0a8b7bfe))
* **tasks:** retry a review post lost to a GitHub rate limit and hold auto-approve until it lands ([dbf9fad](https://github.com/s3ntin3l8/mullion-session-manager/commit/dbf9fad1fe4959314151557d5e6c463c225a319b))
* **tasks:** tell the auto-rebase worker to regenerate generated files instead of hand-merging them ([9908293](https://github.com/s3ntin3l8/mullion-session-manager/commit/99082935bb869fc91b758d5110e3b2d2c3c2742b))
* **tasks:** the late-findings read caches are pruned, resettable and recorded only after a successful ingest ([53cbd9c](https://github.com/s3ntin3l8/mullion-session-manager/commit/53cbd9c44bae0f58d3dcb8d5298704f43e582ee1))
* **tasks:** the late-findings sweep reads an exited reviewer once and tolerates clock skew ([34f96ed](https://github.com/s3ntin3l8/mullion-session-manager/commit/34f96edefc0d47b0794fc792325a2f9b44b7c347))
* **tasks:** the rapid-exit guard covers a shell-tail death with no turn end and its backoff stamp is cleared ([dc80778](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc80778a817374bda1566a4a491fce5a174e5c2c))
* **tasks:** the review-post-failed hold clears on an external merge, survives a stale-head drop and never overwrites another reason ([55f0838](https://github.com/s3ntin3l8/mullion-session-manager/commit/55f0838c404a3de7ead1abcad413bed4d968a438))
* **uiux:** the demo reports a fixed version so screenshots and baselines survive a release ([#2721](https://github.com/s3ntin3l8/mullion-session-manager/issues/2721)) ([56a2e49](https://github.com/s3ntin3l8/mullion-session-manager/commit/56a2e49fe297cacf66b706f315fad2051b85885d))

## [0.3.59](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.58...v0.3.59) (2026-11-07)


### Features

* **browser:** bind browser state and automation to execution targets ([2f6fc74](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f6fc74bb26410c84c17aaa148ef302d5178df97))
* **git:** bind files and source control to the selected session checkout ([5978617](https://github.com/s3ntin3l8/mullion-session-manager/commit/59786171d179316ee2f87a46c6830d45e1843476))
* **git:** session-scoped git routes via the execution-context resolver ([c95544e](https://github.com/s3ntin3l8/mullion-session-manager/commit/c95544e011cbd3d2d1a398ea7ebe3ac86a426391))
* **hosts:** carry agent operations over outbound connections ([9bf2733](https://github.com/s3ntin3l8/mullion-session-manager/commit/9bf2733fa7546c505813d8104e703eded2178bba))
* **hosts:** carry attach, events, control relay and ssh-agent streams over outbound channels ([bce03a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/bce03a282f653029cc81c7584a1902d718be85bc))
* **hosts:** establish authenticated outbound agent channels ([349c51b](https://github.com/s3ntin3l8/mullion-session-manager/commit/349c51b7e62d54f9d81174c21018938531a7ae5e))
* **hosts:** gate launches and operations on negotiated agent support ([2232037](https://github.com/s3ntin3l8/mullion-session-manager/commit/22320377e61f338055544c376a91f28b22bc3e11))
* **hosts:** negotiate agent protocol and operation support ([fc04f8d](https://github.com/s3ntin3l8/mullion-session-manager/commit/fc04f8d6d52c358cec2aba840e1bfc9549e8a77d))
* **hosts:** outbound-capable agents need no advertised URL or inbound port ([4215772](https://github.com/s3ntin3l8/mullion-session-manager/commit/42157724a23bc838adda19a6ca68ca3997207bd9))
* **hosts:** pair execution agents with one-time codes ([a00a5cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/a00a5cbcf9cdcfae920a859293c4083210453d03))
* **hosts:** persistent machine identity and renewable machine credentials ([c7d15a5](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7d15a5717271e2466017532b2a1d62fd1798fc8))
* **previews:** bind dev servers and previews to their execution checkout ([a545d94](https://github.com/s3ntin3l8/mullion-session-manager/commit/a545d94d55e603d67379e6e7b21561fe8404dabd))
* **review-relay:** review_status sees workflow-started reviews and flags stuck ones ([#2645](https://github.com/s3ntin3l8/mullion-session-manager/issues/2645)) ([0d2ad3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/0d2ad3feca5ed68cbb977c70da2ecc27ff33976a)), closes [#2634](https://github.com/s3ntin3l8/mullion-session-manager/issues/2634)
* **scaffold:** let the user cancel a running Generate job ([5863b31](https://github.com/s3ntin3l8/mullion-session-manager/commit/5863b3148e764040a13c7c17930d71f5c32a4a2d))
* **scaffold:** restructure reduces CLAUDE.md to the @AGENTS.md import ([61f33e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/61f33e70aebc3a6488d3d704650c4a0652a57056))
* **scaffold:** warn before a template Preview replaces a finished agent result ([dba3368](https://github.com/s3ntin3l8/mullion-session-manager/commit/dba3368feb7d836d56e5b05ac68f86757e077ec9))
* **tasks:** let an issue name a review focus that the task reviewer must report on ([04cdeae](https://github.com/s3ntin3l8/mullion-session-manager/commit/04cdeae6c7e85a0b8442e549cd799ff5b29c607b))
* **tasks:** the task reviewer checks the diff against the issue's Scope and records the worker's declared decisions ([2e7bf16](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e7bf1646b9718478c0cc64aa35f439a0e046803))


### Bug Fixes

* **browser:** agent-host browser uses the primary-resolved target and reports only its own URL ([d85bcf0](https://github.com/s3ntin3l8/mullion-session-manager/commit/d85bcf0d3ba68b7d3677e367368c0c8754039ad2))
* **browser:** attach and removal paths always release targets, delete storage and retry leaked closes ([1d0ff10](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d0ff10b6e7c8fa65b63684a18205adc18b186b1))
* **browser:** every worktree removal closes browsers and deletes storage through one guarded helper ([ef7caba](https://github.com/s3ntin3l8/mullion-session-manager/commit/ef7caba6bdb20f111c89c11af888e19d485f1e4a))
* **browser:** keep the agent-host browser target across restarts, wire the endpoint and close failed or racing contexts ([39a8a3b](https://github.com/s3ntin3l8/mullion-session-manager/commit/39a8a3b51fa00223126307ac5d8fb42a614d8b5a))
* **browser:** keep the legacy cookie jar for default-checkout sessions and reconcile mixed-version closes ([764779c](https://github.com/s3ntin3l8/mullion-session-manager/commit/764779c28e019b626a0eaf350f621a54620ad130))
* **browser:** one Chromium per machine with a context per target, and the endpoint in the pool key ([494059a](https://github.com/s3ntin3l8/mullion-session-manager/commit/494059afccb9d205c14c6f7316a538236eb7abc3))
* **browser:** re-validate browser bindings and clean up closed and removed targets ([72d17c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/72d17c7d59e4c5340a79525f941b2bc32a7400c2))
* **browser:** sessions get a real endpoint, mixed-version agents agree on one context, and the legacy cookie jar is kept ([28701ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/28701ae34df7fed892a506c42574fcd9be89169d))
* **hosts:** a pairing redeem with a valid code is not blocked by other clients' failed attempts ([15db221](https://github.com/s3ntin3l8/mullion-session-manager/commit/15db22159dc5784795cc964932874e18949bfcfc))
* **hosts:** carry uploads, downloads, preview forwarding and the health ping over the outbound channel ([7f61297](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f612973e43f9d5d66e17a1cd29c6c4187a830e3))
* **hosts:** classify every remote mutation as unknown-outcome and fix the revoked-agent recipe, headless spawn test and stdin descope ([8b34bed](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b34bed498a1a95e2e785ec9fc6d73d2426930d9))
* **hosts:** correct unknown-outcome messaging and pinning, finish adoption edges and host pruning ([a76782f](https://github.com/s3ntin3l8/mullion-session-manager/commit/a76782f295135bb5f1e62c2f3d99e280df6497e8))
* **hosts:** document TLS for the agent channel and probe the launch host's dock config ([c1367de](https://github.com/s3ntin3l8/mullion-session-manager/commit/c1367def52b59d90c41eccf50a504637cfbbef67))
* **hosts:** don't make every Auto placement wait on a host that is known to be down ([11a2c0b](https://github.com/s3ntin3l8/mullion-session-manager/commit/11a2c0b0b032acff35dfd7a5dcb4a227e6a124ea))
* **hosts:** flag and clean up duplicate host rows left by agents that lose their identity ([d0bbcc4](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0bbcc4c26799aad3ce58cc9d6de099ee790db9a))
* **hosts:** harden one-time pairing: unclaimed hosts, rate limit, public URL, code storage ([82d813e](https://github.com/s3ntin3l8/mullion-session-manager/commit/82d813e3e02719bea92bdd0b4e49ed5e532ace22))
* **hosts:** include outbound-only hosts in events, relay, ssh-agent, sync and project creation ([1080f18](https://github.com/s3ntin3l8/mullion-session-manager/commit/1080f18260646f9b70f1e7639d64beaa4f64bc13))
* **hosts:** outbound channel client must not fight a superseded connection ([9b8b1f9](https://github.com/s3ntin3l8/mullion-session-manager/commit/9b8b1f97bd1973207ad681297b17c5fff88a140f))
* **hosts:** outbound channel hardening for channel cap, binding, and rate limiting ([b5b9b64](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5b9b646943121ef10438fa52792923dee6cb54a))
* **hosts:** outbound transfer edge cases for HEAD, truncation, upstream cancel and unknown-length uploads ([9aff242](https://github.com/s3ntin3l8/mullion-session-manager/commit/9aff242ef355b895bbdf17047900fdd5e12ea720))
* **hosts:** preserve explicit placement defaults and keep Auto opt-in ([01bb6b1](https://github.com/s3ntin3l8/mullion-session-manager/commit/01bb6b176ac82b6e0ebcb2dec9b89a0da7060fd5))
* **hosts:** preview websockets honour the preview cap, saturation is visible, and the transfer and busy tests are tightened ([994c019](https://github.com/s3ntin3l8/mullion-session-manager/commit/994c019949a9bb61398d50edecdccfb1bb8b1015))
* **hosts:** queued stream opens keep the stream flag, previews have their own cap, and a busy ping is bounded ([bc2f76b](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc2f76ba86742e8bf0641ee8218ae1c93445498a))
* **hosts:** refuse over-limit outbound transfers with 413 and stream preview responses over the channel ([199063e](https://github.com/s3ntin3l8/mullion-session-manager/commit/199063e890e93ce4a33978e94962af56fe3977f7))
* **hosts:** report an unknown outcome when a channel closes after a mutating request was sent ([09737b2](https://github.com/s3ntin3l8/mullion-session-manager/commit/09737b246222f1b54f70e4d0af3a2966b060b7ba))
* **hosts:** stream openers honour the stream cap, streams are counted separately, and ping treats busy as alive ([0262786](https://github.com/s3ntin3l8/mullion-session-manager/commit/026278629d2dc88e7a6c72952fe43f1e057b032a))
* **hosts:** streams never use the outbound channel because the client is built without channelApp ([3a21f92](https://github.com/s3ntin3l8/mullion-session-manager/commit/3a21f92d6c653d1c4545e872b221ed19deb6216d))
* **hosts:** treat a busy channel like an unreachable host, and keep request slots free of streams ([7587862](https://github.com/s3ntin3l8/mullion-session-manager/commit/7587862a3be46e954ab18f8f96458451833ed76e))
* **hosts:** treat an unread agent protocol as the legacy baseline, not as fully supported ([ed291e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed291e7e9d6f41bce029a3390bf149cac3b38ee3))
* **hosts:** unknown outcome for every mutating remote call, reseed wiring, and the revoked-agent recipe with a headless test ([e6dd955](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6dd955f71a7f3429555554e0760cc07cbe29a17))
* **review-relay:** start a fresh Hermes session when the PR's session was pruned ([#2669](https://github.com/s3ntin3l8/mullion-session-manager/issues/2669)) ([91bc03a](https://github.com/s3ntin3l8/mullion-session-manager/commit/91bc03a1b54cd199774c3a3efe2b381f33dbbd46))
* **review-relay:** walk past retired Hermes sessions instead of giving up after three ([#2681](https://github.com/s3ntin3l8/mullion-session-manager/issues/2681)) ([8ac0ab2](https://github.com/s3ntin3l8/mullion-session-manager/commit/8ac0ab208531bbae9ee3db74c254a1d2fe9ede6f))
* **scaffold:** hide credentialed remote URLs from the git config a generation turn can read ([8f13579](https://github.com/s3ntin3l8/mullion-session-manager/commit/8f135795dd08c3fe81eaea8ce398fb94aad9ada8))
* **scaffold:** keep a generated preview long enough to come back to it ([#2647](https://github.com/s3ntin3l8/mullion-session-manager/issues/2647)) ([0ba9798](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ba97988344f57b69944222a81711cb065ad800c))
* **scaffold:** keep the skill mirrors from drifting and cite the vendor-neutral copy ([b3720db](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3720dbd86d49645f66d4014be06e1642070c2bb))
* **sessions:** callers of createSessionRecord must adopt an unknown spawn outcome, and prompts must report one ([be634db](https://github.com/s3ntin3l8/mullion-session-manager/commit/be634dbfa1ffea4710ee13956e962e68f23359da))
* **sessions:** the session reconciler declares a just-created session dead before its scope exists ([5a013ca](https://github.com/s3ntin3l8/mullion-session-manager/commit/5a013ca85c3d6dce909dc4745bc131dc98919975))
* **skills:** print the matched review references' text so the reviewer actually reads them ([339215d](https://github.com/s3ntin3l8/mullion-session-manager/commit/339215d3a105404fead9a703e1b9e98aed52c592))
* **skills:** size the inlined references to the tool window and keep the readable ones ([#2605](https://github.com/s3ntin3l8/mullion-session-manager/issues/2605)) ([91d4769](https://github.com/s3ntin3l8/mullion-session-manager/commit/91d47692b7f39dc6fe4cbed719f0e1ae639889f2))
* **tasks:** neutralise mentions and markers in the worker decisions written to the PR description ([f1d0a12](https://github.com/s3ntin3l8/mullion-session-manager/commit/f1d0a12722377886d396328275217d4770500246))
* **terminal:** reduced motion no longer leaves the text canvas at 1x ([#2581](https://github.com/s3ntin3l8/mullion-session-manager/issues/2581)) ([ceac1d0](https://github.com/s3ntin3l8/mullion-session-manager/commit/ceac1d0c4c50a6f108d5240b499aff9ed5daa464))
* **uiux:** dev proxy keeps the browser's Host so writes pass the origin check ([#2587](https://github.com/s3ntin3l8/mullion-session-manager/issues/2587)) ([4f12957](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f12957df1fc96e7a530416db65544b92c13417d))
* **uiux:** wait for the terminal to draw the end of a held transcript before the shot ([#2666](https://github.com/s3ntin3l8/mullion-session-manager/issues/2666)) ([b5061ab](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5061abbde2d75322481155cc41f7fd53880b34e))


### Performance Improvements

* **hosts:** cache remote worktree lookups in the execution-context resolver ([d57769d](https://github.com/s3ntin3l8/mullion-session-manager/commit/d57769d6147594a1e972a47c5d3488120131e344))

## [0.3.58](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.57...v0.3.58) (2026-11-02)


### Features

* **github:** configurable GitHub API base for a local fake server ([#2552](https://github.com/s3ntin3l8/mullion-session-manager/issues/2552)) ([8fcb58e](https://github.com/s3ntin3l8/mullion-session-manager/commit/8fcb58e19e6e48397ac7e12e7f1e3a74e9617a67))
* **scaffold:** render the workflow conventions as a markdown list ([5c7c3b1](https://github.com/s3ntin3l8/mullion-session-manager/commit/5c7c3b15db8ca0dd75aab036e9bba0b82a6cbed6))
* **scaffold:** restructure also reports the passages it did not change ([a0d6d38](https://github.com/s3ntin3l8/mullion-session-manager/commit/a0d6d38f6dfbc59969428a402d1b04af46d3f748))
* **scaffold:** say when a remote generation turn ran without the read canary ([45968a9](https://github.com/s3ntin3l8/mullion-session-manager/commit/45968a926fbd24c7fc84549fc94d4aabcc65f17e))
* **tasks:** demo-only fixture route seeds tasks in every lifecycle state ([#2560](https://github.com/s3ntin3l8/mullion-session-manager/issues/2560)) ([9c19da6](https://github.com/s3ntin3l8/mullion-session-manager/commit/9c19da66797b6444843a2a93d6c77adfcb9e4929))


### Bug Fixes

* **scaffold:** flag generated content whose cited paths mostly do not exist ([766d8de](https://github.com/s3ntin3l8/mullion-session-manager/commit/766d8de871706b93bda0097fc4a324b6d31186b0))
* **scaffold:** hide the operator's real HOME from sandboxed generation turns ([#2558](https://github.com/s3ntin3l8/mullion-session-manager/issues/2558)) ([663481d](https://github.com/s3ntin3l8/mullion-session-manager/commit/663481d7aa6002de02b0b267232c7f791f11a460))
* **scaffold:** the conventions drift banner still names the old Preview button ([76deb03](https://github.com/s3ntin3l8/mullion-session-manager/commit/76deb03c5dd25779a7a749aaafad55bc56718741))
* **scaffold:** the conventions say .wt/&lt;branch&gt;, which nests for a branch with a slash ([a81444a](https://github.com/s3ntin3l8/mullion-session-manager/commit/a81444a7d5ae3a1d616d3af616c5c3e6bdbf1ded))
* **scaffold:** widen the restructure brief to every instruction file and add a context budget ([f4857da](https://github.com/s3ntin3l8/mullion-session-manager/commit/f4857da571b5108210b64a1be0a4a257cac24a1b))
* **tasks:** a merge that supersedes a live task copy leaves its worker running ([55f607c](https://github.com/s3ntin3l8/mullion-session-manager/commit/55f607cbf770e481cff60f0e604a03a6894fd0fd))
* **tasks:** Retry adopts a failed task's leftover worktree instead of colliding with it ([#2563](https://github.com/s3ntin3l8/mullion-session-manager/issues/2563)) ([622715b](https://github.com/s3ntin3l8/mullion-session-manager/commit/622715bbed31d85e4f829e23790d8d67e27c9529))
* **uiux:** Tasks tab row labels mix issue numbers and task ids ([f8210d6](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8210d66bcb3efea30b060ba54cb7aaf9e333c08))

## [0.3.57](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.56...v0.3.57) (2026-11-01)


### Features

* **github:** conversation items as collapsible cards, newest first ([#2523](https://github.com/s3ntin3l8/mullion-session-manager/issues/2523)) ([6828ce5](https://github.com/s3ntin3l8/mullion-session-manager/commit/6828ce53327446d6172dbfa4952362c6ec25c8df))
* **scaffold:** run Generate as a background job (job registry, start and status routes) ([adf404e](https://github.com/s3ntin3l8/mullion-session-manager/commit/adf404eb0278b9db375626d49a23f61b6ac4a0a0))
* **scaffold:** show Generate progress in the Scaffold panel and reattach to a running job ([5e922c4](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e922c461a73ebfa64c19d1a9c3a072231c88e94))
* **tasks:** choose the provider and model for a task in the detail panel ([be6ba99](https://github.com/s3ntin3l8/mullion-session-manager/commit/be6ba993ece95c29cd72484d1e09e95deafb2582))
* **tasks:** delete a task's local branch once its PR is confirmed merged ([#2510](https://github.com/s3ntin3l8/mullion-session-manager/issues/2510)) ([84e0dd6](https://github.com/s3ntin3l8/mullion-session-manager/commit/84e0dd60e3290ca01333eb4fb728c7a3cc947eae))
* **tasks:** keep a diagnostic snapshot when a worker fails with no commits ([2cd284d](https://github.com/s3ntin3l8/mullion-session-manager/commit/2cd284df7670c793e9d34b723fa7a23b2660ac14))
* **tasks:** re-run a review without sending the task back ([#2527](https://github.com/s3ntin3l8/mullion-session-manager/issues/2527)) ([4e3e092](https://github.com/s3ntin3l8/mullion-session-manager/commit/4e3e09288bb1f2be7c252309bceb0b9024c5f02d))


### Bug Fixes

* **dock:** npm run dev:backend strips the hosting session's injected MULLION_* variables ([#2502](https://github.com/s3ntin3l8/mullion-session-manager/issues/2502)) ([18cb14e](https://github.com/s3ntin3l8/mullion-session-manager/commit/18cb14eadbb8aaccfe2a0d41272c7b9ddcfdb306))
* **dock:** the dock branch picker runs off-screen and can't be searched ([509706c](https://github.com/s3ntin3l8/mullion-session-manager/commit/509706c67fca07c80f3d4eeb8c05cf29031eb7fd))
* **github:** the Manual filter shows PRs and issues not run by Task Master ([#2514](https://github.com/s3ntin3l8/mullion-session-manager/issues/2514)) ([df2dc5d](https://github.com/s3ntin3l8/mullion-session-manager/commit/df2dc5d27ec8011e0caae228a11fde8e075d1397))
* **opencode:** treat a provider usage-limit stop as a rate limit, not a no-commits failure ([b216973](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2169730c0d330c93a80929c519ec2ea06ce61a4))
* **scaffold:** don't cut marker text out of longer tokens or code when removing an orphan marker ([72a0f09](https://github.com/s3ntin3l8/mullion-session-manager/commit/72a0f09ad9cdd7ce492fd0b60e3e15e0942fb39c))
* **scaffold:** force-add gitignored scaffold targets and let the skill and reviewer be left out ([d9443e6](https://github.com/s3ntin3l8/mullion-session-manager/commit/d9443e6ffd9de62f8e2cd9b7609fbab9cba24697))
* **scaffold:** keep existing-instructions row label and radio group from squeezing each other ([814638f](https://github.com/s3ntin3l8/mullion-session-manager/commit/814638f9d033152e2334d7316411dbb5892f52de))
* **scaffold:** keep the Scaffold panel's form and preview across unmounts and recover a live preview ([bcbed4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/bcbed4b76d6a4c8265ccc8f64a9a210a1cbb9b78))
* **scaffold:** let codex generation turns read the repo inside Mullion's sandbox ([#2484](https://github.com/s3ntin3l8/mullion-session-manager/issues/2484)) ([29a33af](https://github.com/s3ntin3l8/mullion-session-manager/commit/29a33afad209a82c4d07f563d69b39dc85a5a4aa))
* **scaffold:** make GenerationTurnResult.sandboxed optional for version-skewed agents ([#1910](https://github.com/s3ntin3l8/mullion-session-manager/issues/1910)) ([1d2a05b](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d2a05b2c212a539d9982658fb6bdddb097821b2))
* **scaffold:** make the Scaffold panel's agent and template paths unmistakable ([#2493](https://github.com/s3ntin3l8/mullion-session-manager/issues/2493)) ([34ae4c5](https://github.com/s3ntin3l8/mullion-session-manager/commit/34ae4c5d1137848339c910a7fd596a872c38a282))
* **tasks:** keep a structured review's sections when its summary runs long ([#2500](https://github.com/s3ntin3l8/mullion-session-manager/issues/2500)) ([3422e22](https://github.com/s3ntin3l8/mullion-session-manager/commit/3422e221ec4c237f0fa97fb5925950dc461288ca))
* **tasks:** record a manually merged closing PR as merged, clearing the needs-merge badge ([#2503](https://github.com/s3ntin3l8/mullion-session-manager/issues/2503)) ([fae760a](https://github.com/s3ntin3l8/mullion-session-manager/commit/fae760a602bfdd20a3a292a1426a7fd16f2857c9))
* **tasks:** refuse Retry on a task copy superseded by a project merge ([#2524](https://github.com/s3ntin3l8/mullion-session-manager/issues/2524)) ([c02bc2c](https://github.com/s3ntin3l8/mullion-session-manager/commit/c02bc2ceaa901ef5dba8775fcd60a25573acf2f7)), closes [#2292](https://github.com/s3ntin3l8/mullion-session-manager/issues/2292)
* **tasks:** Reject sends the feedback to the task's live worker ([#2516](https://github.com/s3ntin3l8/mullion-session-manager/issues/2516)) ([5e0959d](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e0959d6d0b876a1567f404fbf5f8a324b8b35d5))
* **tasks:** task detail agent dropdowns show the issue-body directive, not just the project default ([15a015b](https://github.com/s3ntin3l8/mullion-session-manager/commit/15a015b6f723de4cc01c0fc71568ce277d5ba70f))
* **terminal:** answer a program's startup color query from the backend even when a pane is attached ([#2526](https://github.com/s3ntin3l8/mullion-session-manager/issues/2526)) ([569bfb1](https://github.com/s3ntin3l8/mullion-session-manager/commit/569bfb10e5ea04aa27c949b45bd85d5d6bd4a779))
* **uiux:** auto-place sidebar kebab menus within the visible viewport ([9e80232](https://github.com/s3ntin3l8/mullion-session-manager/commit/9e802329a27f21162d43219b4d520e33ababec8b))
* **uiux:** row action buttons no longer shift, and branches delete in two clicks ([#2511](https://github.com/s3ntin3l8/mullion-session-manager/issues/2511)) ([8293152](https://github.com/s3ntin3l8/mullion-session-manager/commit/8293152d6eab8452ad88fc98044909c97351563b))
* **uiux:** tooltips render on top of the page in both themes ([#2513](https://github.com/s3ntin3l8/mullion-session-manager/issues/2513)) ([dc5d751](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc5d75169ba422dec17334a32ce223bd36dd2bab))

## [0.3.56](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.55...v0.3.56) (2026-10-31)


### Features

* **git:** keep Mullion-managed checkouts on remote hosts fetched ([0ceb2f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ceb2f022e0f77eab228cc2bf45c0742583bb89f))
* **hosts:** git/GitHub auth for sessions on remote hosts ([631872d](https://github.com/s3ntin3l8/mullion-session-manager/commit/631872d5b567b44909b391ef96b216727bbdd5fb))
* **placement:** materialize a checkout on first placement to a host ([c96fe20](https://github.com/s3ntin3l8/mullion-session-manager/commit/c96fe20842d672b9c4a96feb7480b177396ca284))
* **projects:** per-project setup recipe after clone and worktree cut ([#2398](https://github.com/s3ntin3l8/mullion-session-manager/issues/2398)) ([0a43cbe](https://github.com/s3ntin3l8/mullion-session-manager/commit/0a43cbe3efd335af8f1a21b78547892373b2cb4d))
* **skills:** a review-reference index and lookup script, with the task review loop references ([#2444](https://github.com/s3ntin3l8/mullion-session-manager/issues/2444)) ([2731ea2](https://github.com/s3ntin3l8/mullion-session-manager/commit/2731ea218d0d991f1b52706568768ad2dc8d6575))
* **skills:** review references for settings, routes, dock and frontend state ([#2462](https://github.com/s3ntin3l8/mullion-session-manager/issues/2462)) ([e4ed7c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4ed7c3326cc5efcb2059b86607dc51bc62f6e95))
* **skills:** review references for the rest of the task loop, boot, sessions and hosts ([#2455](https://github.com/s3ntin3l8/mullion-session-manager/issues/2455)) ([ad81e48](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad81e484388f0df32b1a5acb8c1517a250266d36))
* **tasks:** a Tasks tab in the right sidebar; fold Task Master into the GitHub rows ([#2463](https://github.com/s3ntin3l8/mullion-session-manager/issues/2463)) ([c760aa5](https://github.com/s3ntin3l8/mullion-session-manager/commit/c760aa572eb968fc088c1cf2772e97bd6a8c4cc6))
* **tasks:** Hermes as a Task Master review agent ([#2420](https://github.com/s3ntin3l8/mullion-session-manager/issues/2420)) ([81515ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/81515ec825da64d8f148062f7c6188876e43fdb1))
* **uiux:** show and choose the Hermes reviewer ([ab996ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab996eaab99b39886c932938e562f614c515d7a0))


### Bug Fixes

* **deploy:** pin the install test's PATH and report a failed other-role plist removal ([6fc4ff1](https://github.com/s3ntin3l8/mullion-session-manager/commit/6fc4ff15346b78298e0ad6d3fc266591225f0746))
* **github:** the GitHub rail icon opens the list, not the attention PR ([#2445](https://github.com/s3ntin3l8/mullion-session-manager/issues/2445)) ([953337b](https://github.com/s3ntin3l8/mullion-session-manager/commit/953337b67d065d1ba9c7c3137694949a86da643c))
* **git:** the git-doctor fsck-timeout test races a 1 ms window ([1fb5953](https://github.com/s3ntin3l8/mullion-session-manager/commit/1fb59531558414e18c2f844671cef273af46d709))
* **scaffold:** make sandboxed generation turns work for claude and codex ([#2436](https://github.com/s3ntin3l8/mullion-session-manager/issues/2436)) ([83b6918](https://github.com/s3ntin3l8/mullion-session-manager/commit/83b691887d228cab70334542ae176a7fa56ac6fb))
* **tasks:** a Hermes review re-requested at the same head replays the old run ([e96b454](https://github.com/s3ntin3l8/mullion-session-manager/commit/e96b454f31c3a2bae7e82a2d5d715f7c585fd504))
* **tasks:** an issue closed by a merged PR marks its unclaimed task done, not failed ([6f1e536](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f1e536358bfd8ba858c142b830aa5da05153394))
* **tasks:** reconcile ambiguous merge timeouts before reporting failure ([f69a57b](https://github.com/s3ntin3l8/mullion-session-manager/commit/f69a57b738dadca8249024f42a5a8ab4ad25a026))
* **tasks:** review prompt treats defects found by reading as warnings and carries a review method ([ee432fc](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee432fc12a3671bcef0285250f5e0bf3de22beee))
* **tasks:** stop swallowing the git-status and check-run failures ([#2460](https://github.com/s3ntin3l8/mullion-session-manager/issues/2460)) ([1225278](https://github.com/s3ntin3l8/mullion-session-manager/commit/12252789eb28beccfaed713c2203c916a9db459b))

## [0.3.55](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.54...v0.3.55) (2026-10-31)


### Features

* **browser:** turn the browser feature on from Settings → Browser ([9fcb328](https://github.com/s3ntin3l8/mullion-session-manager/commit/9fcb328fffea4ecc86d0f6cb3b08f6f6a6439722))
* **git:** consistent git identity for agent sessions on every host ([3ce874b](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ce874b8b3e8cb3ddac97b5ac50320b70ac1db47))
* **github:** add a Refresh button to the GitHub sidebar toolbar ([1785af8](https://github.com/s3ntin3l8/mullion-session-manager/commit/1785af8aa916d9f13278311d4e9dfb06a8c6cbce))
* **github:** distinguish Task Master tasks from sessions on PR and issue rows ([#2352](https://github.com/s3ntin3l8/mullion-session-manager/issues/2352)) ([38a6731](https://github.com/s3ntin3l8/mullion-session-manager/commit/38a67319530ec9f5a7a7ee444a1ef075b8989f4f))
* **hosts:** Mullion-owned checkout root and a remote clone endpoint ([#2325](https://github.com/s3ntin3l8/mullion-session-manager/issues/2325)) ([c9e99f9](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9e99f9435df99f7356cdf1a30ce5ab8a2acbd3e))
* **review-relay:** a Hermes run client and a reply-mode review prompt ([a2152d8](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2152d83191a555de6d1fb9cedef71c4faf17013))
* **scaffold:** skip skill and reviewer generation on an instructions-only pass ([#2333](https://github.com/s3ntin3l8/mullion-session-manager/issues/2333)) ([ca5330e](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca5330ea7718305ce5519f4efb8227e565b6a0d8))
* **tasks:** offer the fix-it session from the task drawer, like the sidebar PR view ([4016cea](https://github.com/s3ntin3l8/mullion-session-manager/commit/4016cea6b66c689d5c9389cc1f506a1ac76fa624))
* **tasks:** PR sidebar offers the full set of task actions ([02191d4](https://github.com/s3ntin3l8/mullion-session-manager/commit/02191d4378bc894ce982bf834b750a72badccf5f))
* **tasks:** show on the board when a done task's PR is still open and needs a merge ([81c4386](https://github.com/s3ntin3l8/mullion-session-manager/commit/81c4386265293fba8dc920355180190182175b3f))
* **tasks:** surface Task Master status in the right sidebar GitHub view ([0cc584a](https://github.com/s3ntin3l8/mullion-session-manager/commit/0cc584ab4c3ffd293270abcabaddba72340022bd))
* **uiux:** make the right sidebar's project picker its header ([a40cb0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a40cb0e8363164b8fc7bd76a17c86e035f9f5ffa))


### Bug Fixes

* **github:** reopening the GitHub sidebar lands on the list, not the last-opened PR ([dadfe1e](https://github.com/s3ntin3l8/mullion-session-manager/commit/dadfe1e384e99d6d0eeee0b5ce46ba1fb5b29a51))
* **scaffold:** make upsertMarkedRegion drop an orphan marker instead of duplicating the region ([#2331](https://github.com/s3ntin3l8/mullion-session-manager/issues/2331)) ([4ed5b70](https://github.com/s3ntin3l8/mullion-session-manager/commit/4ed5b702d17926a2c70bd5329d243b617f6a9236))
* **sessions:** sessions started from a PR, issue, branch or worktree ignore the skip-permissions setting ([05cef40](https://github.com/s3ntin3l8/mullion-session-manager/commit/05cef40e367d0c083a4b2feb86480d8da61359b3))
* **tasks:** close the task drawer after deleting its task ([#2358](https://github.com/s3ntin3l8/mullion-session-manager/issues/2358)) ([843f6ef](https://github.com/s3ntin3l8/mullion-session-manager/commit/843f6ef3389fe1dd926ac058a988bb988a5ac4a6))
* **tasks:** end the auto-rebase review hold-back early when the rebase worker is done ([ec08938](https://github.com/s3ntin3l8/mullion-session-manager/commit/ec08938eb84f5df328e55d82f77d64ffb8d241fe))
* **tasks:** GitHub sidebar squash-merge marks the linked task done and archives it ([a20f323](https://github.com/s3ntin3l8/mullion-session-manager/commit/a20f323d21680a72f8b33ecb6cb3699724a6b6d9))
* **tasks:** hold dispatch of a claimed task until its blockers close ([3c9d7ca](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c9d7ca1986f6e80cf6933e2640353d005a34a43))
* **tasks:** issue sidebar Start session defers to a queued Task Master task ([a2b35f7](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2b35f74125429cb20e36e7df1c4e5b3efb6cb8a))
* **tasks:** keep the delete confirm where the Delete task button was ([f3db0f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/f3db0f4bfb25b0b8b4c6c546262a537724b4c5d0))
* **tasks:** PR sidebar Address changes / Fix conflicts goes through Task Master for a task PR ([7e0898e](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e0898e54ae6fb6ff401cd0d0f13c978d1d95f6e))
* **tasks:** PR sidebar re-review targets the task's own reviewer, not Hermes ([06abc4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/06abc4a6e5a86a80aec22fae63e0edf52804b4b1))
* **tasks:** removing Manual: true from an issue body leaves its task parked in backlog ([ebf60e5](https://github.com/s3ntin3l8/mullion-session-manager/commit/ebf60e5aaf6797aa217506e6dcd3b4db662a0fa0))
* **tasks:** reset auto-approve retry backoff on each new verdict and return to the worker ([2366821](https://github.com/s3ntin3l8/mullion-session-manager/commit/23668213065e0e8918c1ca71cfd328d691bdfe34))
* **tasks:** show the review and auto-rebase state of a reviewing task ([#2376](https://github.com/s3ntin3l8/mullion-session-manager/issues/2376)) ([9ad92be](https://github.com/s3ntin3l8/mullion-session-manager/commit/9ad92be95699739258890ac68379b5318247265b))
* **tasks:** treat a red optional CI check as work to fix, not as ready to merge ([#2375](https://github.com/s3ntin3l8/mullion-session-manager/issues/2375)) ([c1cdec7](https://github.com/s3ntin3l8/mullion-session-manager/commit/c1cdec72331b4482f8737a514c63d32b8d5673b1))
* **uiux:** collapse the task board's ad-hoc sessions lane by default ([172c216](https://github.com/s3ntin3l8/mullion-session-manager/commit/172c216b1ec3d87f530e97080ca5a5ffd72f05d3))
* **uiux:** GitHub sidebar rows shift layout when hover actions appear ([4867181](https://github.com/s3ntin3l8/mullion-session-manager/commit/48671812502f3c3bdfb040df3275be35084d3a41))
* **uiux:** the session icon is invisible in the PR action bar and icon tooltips are slow ([8376e59](https://github.com/s3ntin3l8/mullion-session-manager/commit/8376e592acef22da7a0e1c50762eddd909ea8566))
* **uiux:** theme text inputs, search fields and selects with shared primitives ([e38f656](https://github.com/s3ntin3l8/mullion-session-manager/commit/e38f656519822bfb61321527f3fe3d05d8904171))

## [0.3.54](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.53...v0.3.54) (2026-10-30)


### Features

* **hosts:** detect and report host capabilities (Xcode, Android emulator) ([#2310](https://github.com/s3ntin3l8/mullion-session-manager/issues/2310)) ([15ffd3c](https://github.com/s3ntin3l8/mullion-session-manager/commit/15ffd3ceb2030fb19c0b0dad2cc3e59b8573b9f6))
* **placement:** capability flags — a project can require Xcode or an Android emulator ([#2315](https://github.com/s3ntin3l8/mullion-session-manager/issues/2315)) ([5100b02](https://github.com/s3ntin3l8/mullion-session-manager/commit/5100b0269cc2473281b6b44c3d8c1e33359d6eca))
* **scaffold:** let generation restructure or report on existing instruction files ([#2323](https://github.com/s3ntin3l8/mullion-session-manager/issues/2323)) ([dde02ec](https://github.com/s3ntin3l8/mullion-session-manager/commit/dde02ec0e6ce5753db891a2cfede9c94617f9a0b))
* **scaffold:** offer the agent generation turn in the Scaffold panel ([#2318](https://github.com/s3ntin3l8/mullion-session-manager/issues/2318)) ([181efcf](https://github.com/s3ntin3l8/mullion-session-manager/commit/181efcf8f9de4a95993ee91fee4eee7a62ccbad3))


### Bug Fixes

* **github:** use the account for user-initiated GitHub actions, the App only for Task Master ([343288d](https://github.com/s3ntin3l8/mullion-session-manager/commit/343288d66ee8b3125ab8e41dbc4beb71d9499209))
* **scaffold:** drop the stale local-host-only notices for remote projects ([#2329](https://github.com/s3ntin3l8/mullion-session-manager/issues/2329)) ([8a61f49](https://github.com/s3ntin3l8/mullion-session-manager/commit/8a61f49b64fad16ac815a40c48c2bf97b7aa3d00)), closes [#2317](https://github.com/s3ntin3l8/mullion-session-manager/issues/2317)
* **tasks:** read branch protection with a dedicated App scope and flag unreadable required checks ([4f5da17](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f5da1786a17ba4c00efb51502c38eebb4b7c185))
* **windows:** hide the console windows the agent-CLI probe opens ([#2313](https://github.com/s3ntin3l8/mullion-session-manager/issues/2313)) ([4b90846](https://github.com/s3ntin3l8/mullion-session-manager/commit/4b90846813fb8fa6a0c7791efc7da24e2a18c5e0))

## [0.3.53](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.52...v0.3.53) (2026-10-30)


### Features

* **github:** count a strict-protection behind PR in the right-rail attention badge ([#2302](https://github.com/s3ntin3l8/mullion-session-manager/issues/2302)) ([715d29e](https://github.com/s3ntin3l8/mullion-session-manager/commit/715d29e3dd1a99bea1722a4f2fea76990ba9b801)), closes [#2287](https://github.com/s3ntin3l8/mullion-session-manager/issues/2287)
* **github:** count unresolved conversations in the attention badge ([#2288](https://github.com/s3ntin3l8/mullion-session-manager/issues/2288)) ([baf6429](https://github.com/s3ntin3l8/mullion-session-manager/commit/baf64292a2e6069fb8b26b516146209862fd6624))
* **github:** warn before the sidebar posts with a token that can't write ([#2301](https://github.com/s3ntin3l8/mullion-session-manager/issues/2301)) ([9d0164b](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d0164b25da8a3585c410f5fb08f995a9fb64090)), closes [#2285](https://github.com/s3ntin3l8/mullion-session-manager/issues/2285)
* **placement:** only place on hosts that have the agent CLI ([#2308](https://github.com/s3ntin3l8/mullion-session-manager/issues/2308)) ([f8bfa04](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8bfa044dd90f2ccda29ee9be229b076ec59fb61))
* **placement:** report excluded hosts; host roles steer automatic placement ([#2304](https://github.com/s3ntin3l8/mullion-session-manager/issues/2304)) ([666789e](https://github.com/s3ntin3l8/mullion-session-manager/commit/666789e54b106911ce9acb780d7df70473a6206a))
* **projects:** coordinator target list and target-project consent for cross-project children ([#2295](https://github.com/s3ntin3l8/mullion-session-manager/issues/2295)) ([44899c5](https://github.com/s3ntin3l8/mullion-session-manager/commit/44899c557a797cd542727717f3eb8fe53192cc9a))
* **projects:** name each project's host in the merge banner, check duplicates automatically ([#2293](https://github.com/s3ntin3l8/mullion-session-manager/issues/2293)) ([8eca4c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/8eca4c3ddff53adefc4da14957a09cca1064d67e))
* **projects:** placement steering flags (platform, allow burst) ([#2309](https://github.com/s3ntin3l8/mullion-session-manager/issues/2309)) ([2058408](https://github.com/s3ntin3l8/mullion-session-manager/commit/2058408509f15b3551a428ae41de20a01fb72e83))
* **sessions:** launcher host target (project host, another host, or Auto) ([#2307](https://github.com/s3ntin3l8/mullion-session-manager/issues/2307)) ([db8e91e](https://github.com/s3ntin3l8/mullion-session-manager/commit/db8e91ec8f01021f2800bd7dce2794d64c2f32ce))
* **sessions:** let a coordinator message an existing top-level session, with the target's consent ([#2305](https://github.com/s3ntin3l8/mullion-session-manager/issues/2305)) ([160088b](https://github.com/s3ntin3l8/mullion-session-manager/commit/160088b95d84dd6223073e10567cc2afd5cbb89c))
* **sessions:** read a session's conversation as plain text (session transcript) ([#2294](https://github.com/s3ntin3l8/mullion-session-manager/issues/2294)) ([c4ae0aa](https://github.com/s3ntin3l8/mullion-session-manager/commit/c4ae0aa477bec79420088c655e2da9d20ecf8eaa))
* **sessions:** streaming ops (events subscribe, attach) over the control relay ([#2298](https://github.com/s3ntin3l8/mullion-session-manager/issues/2298)) ([f81af1e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f81af1ee5072782419b6c56f4f9558b340fad2db))
* **sidebar:** host badge on every session once a project spans hosts ([#2303](https://github.com/s3ntin3l8/mullion-session-manager/issues/2303)) ([08c7c67](https://github.com/s3ntin3l8/mullion-session-manager/commit/08c7c670a344b990f79c1cd91294d9078f20c5c5))
* **windows:** serve the control relay on a named pipe for Windows agent hosts ([#2299](https://github.com/s3ntin3l8/mullion-session-manager/issues/2299)) ([3fc7e13](https://github.com/s3ntin3l8/mullion-session-manager/commit/3fc7e13bf7bfd31fe81eca6c14f064fd3542d8fe))


### Bug Fixes

* **github:** the PR list checks ancestry before saying a PR is behind ([#2297](https://github.com/s3ntin3l8/mullion-session-manager/issues/2297)) ([f152b2e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f152b2eb5e812131ec1a37e8c104a2dc2d2c8bdc)), closes [#2284](https://github.com/s3ntin3l8/mullion-session-manager/issues/2284)
* **tasks:** never auto-claim an archived task ([#2291](https://github.com/s3ntin3l8/mullion-session-manager/issues/2291)) ([143f7a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/143f7a20089e43ba7bf95b50a11934a34d9f1806))
* **terminal:** forward the terminal palette to remote agent hosts ([#2290](https://github.com/s3ntin3l8/mullion-session-manager/issues/2290)) ([45dee70](https://github.com/s3ntin3l8/mullion-session-manager/commit/45dee70c0e8357468339bd623a81c6e4eee034e7))

## [0.3.52](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.51...v0.3.52) (2026-10-29)


### Features

* **github:** post sidebar comments and reviews as you, not the Mullion App ([#2282](https://github.com/s3ntin3l8/mullion-session-manager/issues/2282)) ([4323965](https://github.com/s3ntin3l8/mullion-session-manager/commit/4323965d0680663eeb50d4f51c8a563d6bea3113)), closes [#2049](https://github.com/s3ntin3l8/mullion-session-manager/issues/2049)
* **github:** show who an issue comment and a thread reply post as ([#2283](https://github.com/s3ntin3l8/mullion-session-manager/issues/2283)) ([0cddc4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/0cddc4b3f17a3350ab48c14a526d57c405c30978))
* **github:** sticky PR/issue header, next-step action bar, issue filter popover ([#2264](https://github.com/s3ntin3l8/mullion-session-manager/issues/2264)) ([1b01ec7](https://github.com/s3ntin3l8/mullion-session-manager/commit/1b01ec724479cdbe48a9416eb79749dd0303eb2c))
* **hosts:** generate agent tokens, optional base URL and token rotation on Add host ([#2266](https://github.com/s3ntin3l8/mullion-session-manager/issues/2266)) ([87e62e2](https://github.com/s3ntin3l8/mullion-session-manager/commit/87e62e2a56f6af2eac13af66a9083429b4eefa3f))
* **projects:** merge a duplicate project into its same-repo survivor ([#2278](https://github.com/s3ntin3l8/mullion-session-manager/issues/2278)) ([e6a9bf7](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6a9bf7843922a5a6a5adccbc14cd3a32d8619aa)), closes [#2232](https://github.com/s3ntin3l8/mullion-session-manager/issues/2232)
* remove confirmed orphan worktree directories ([#2221](https://github.com/s3ntin3l8/mullion-session-manager/issues/2221)) ([d4ec68c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d4ec68c2c8ed0098c96d3e8e301ab578c6d665fb))
* **tasks:** push when an approved task waits for a human ([#2281](https://github.com/s3ntin3l8/mullion-session-manager/issues/2281)) ([71b5750](https://github.com/s3ntin3l8/mullion-session-manager/commit/71b5750341bbe1abc095ce0d99c6e27308f253f7))
* **windows:** generated agent token, bind address and an Apps entry in the installer ([#2262](https://github.com/s3ntin3l8/mullion-session-manager/issues/2262)) ([72f6546](https://github.com/s3ntin3l8/mullion-session-manager/commit/72f654603727e5d19caa386b30e5807cf9f70481))
* **windows:** run the agent as a windowless, Mullion-branded copy of Node ([#2277](https://github.com/s3ntin3l8/mullion-session-manager/issues/2277)) ([59f450b](https://github.com/s3ntin3l8/mullion-session-manager/commit/59f450ba31442386650c0d9a7bb870b6518baa05))


### Bug Fixes

* **github:** count standing change-requests and name open-conversation merge blocks ([#2253](https://github.com/s3ntin3l8/mullion-session-manager/issues/2253)) ([d5f4eb1](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5f4eb1a14cc9a1f23d1b2997bdde54fd2b5245c))
* **github:** make Update branch the next step when strict protection holds a PR back ([#2279](https://github.com/s3ntin3l8/mullion-session-manager/issues/2279)) ([1d6de9d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d6de9da411de08b62c81e95ebccbd856032eb6f))
* **hosts:** an unreachable host no longer stalls GET /api/sessions or a new session's pane ([#2273](https://github.com/s3ntin3l8/mullion-session-manager/issues/2273)) ([fa5db68](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa5db681e210c829c37b6078ce367f4f1e25db6c))
* **projects:** attach a checkout of an existing repo instead of creating a duplicate project ([#2265](https://github.com/s3ntin3l8/mullion-session-manager/issues/2265)) ([a389fe8](https://github.com/s3ntin3l8/mullion-session-manager/commit/a389fe88099559381aae234f67c59ae2ea9a59c6))
* **projects:** projects that share a repo no longer duplicate tasks or lose a shared webhook ([#2254](https://github.com/s3ntin3l8/mullion-session-manager/issues/2254)) ([fe71059](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe71059225495e8dfc754ce03652454778b586e1))
* **relay:** tell the client when the primary closes its channel, and answer 503 during shutdown ([#2274](https://github.com/s3ntin3l8/mullion-session-manager/issues/2274)) ([e8c7558](https://github.com/s3ntin3l8/mullion-session-manager/commit/e8c7558833f7afc41349a9de8f88be54cc228d91))
* **sessions:** adopt restart-surviving sessions on demand ([#2275](https://github.com/s3ntin3l8/mullion-session-manager/issues/2275)) ([b857207](https://github.com/s3ntin3l8/mullion-session-manager/commit/b857207b735675d09a72fa828f53c1bc4f59e025)), closes [#2271](https://github.com/s3ntin3l8/mullion-session-manager/issues/2271)
* **tasks:** show an approved task as waiting on you, the latest review round first, and where a task will run ([#2263](https://github.com/s3ntin3l8/mullion-session-manager/issues/2263)) ([998f30f](https://github.com/s3ntin3l8/mullion-session-manager/commit/998f30f8613b7a25f5de64a0cc80d1c58c69931a))
* **terminal:** answer DA1/DA2 on replay so Claude Code applies the replayed palette reply ([#2256](https://github.com/s3ntin3l8/mullion-session-manager/issues/2256)) ([70ff389](https://github.com/s3ntin3l8/mullion-session-manager/commit/70ff38996c11eb3787e6f22b325dea69e3c16c39))
* **terminal:** answer startup color/DA1 queries from the backend while no browser is attached ([#2267](https://github.com/s3ntin3l8/mullion-session-manager/issues/2267)) ([32def04](https://github.com/s3ntin3l8/mullion-session-manager/commit/32def041fb08044a25f6662adb4bb4bd30e6ae75))
* **uiux:** light-theme --y text clears 4.5:1 ([#2269](https://github.com/s3ntin3l8/mullion-session-manager/issues/2269)) ([d78395b](https://github.com/s3ntin3l8/mullion-session-manager/commit/d78395bd7dbb0e32c5de31b9437726e8ecedc15a))
* **worktrees:** resolve remote session path aliases ([#2276](https://github.com/s3ntin3l8/mullion-session-manager/issues/2276)) ([22599cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/22599cb1efe8c780fd1b338527ec4c04244fb755))


### Performance Improvements

* **worktrees:** reduce reclaim sweep path checks ([#2286](https://github.com/s3ntin3l8/mullion-session-manager/issues/2286)) ([63023a6](https://github.com/s3ntin3l8/mullion-session-manager/commit/63023a675b3efec27c65754f3e54e63e361f0dfa))

## [0.3.51](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.50...v0.3.51) (2026-10-28)


### Features

* **agents:** steer agents to Mullion's browser for project UI work ([#2223](https://github.com/s3ntin3l8/mullion-session-manager/issues/2223)) ([76f8ced](https://github.com/s3ntin3l8/mullion-session-manager/commit/76f8ced2e880984c4e69bfd6f09a0b6f01aee17f))
* **github:** GitHub sidebar issue search by number ([a50ec4f](https://github.com/s3ntin3l8/mullion-session-manager/commit/a50ec4f62b7f3f5a671faa58da4261fcba71247c))
* **github:** offer Update branch for a behind PR on repos without strict protection ([6cab261](https://github.com/s3ntin3l8/mullion-session-manager/commit/6cab261114bd422e114eb8504854d2e15e4dc6b7))
* **opencode:** run opencode database compaction as a background job the page polls ([014bf87](https://github.com/s3ntin3l8/mullion-session-manager/commit/014bf8790af605b79410d1b3dc6fbda1c383f3c2))
* **palette:** keep redundant commands searchable ([#2170](https://github.com/s3ntin3l8/mullion-session-manager/issues/2170)) ([3d35d3c](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d35d3c9f86f1b6b6be32b5eded5a7c4f0b15b9e))
* **previews:** add named project preview targets ([#2217](https://github.com/s3ntin3l8/mullion-session-manager/issues/2217)) ([400daf1](https://github.com/s3ntin3l8/mullion-session-manager/commit/400daf1353cbdb22230ba19ca7bd6e907de36932))
* **projects:** GET /api/projects/:id, a single-project read (found in [#2090](https://github.com/s3ntin3l8/mullion-session-manager/issues/2090)) ([6f68539](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f68539fa8ae7fab1751cc047807e00a6d2bd7f3)), closes [#2148](https://github.com/s3ntin3l8/mullion-session-manager/issues/2148)
* **pty-host:** version the master/client handshake so an update cannot strand sessions ([#2174](https://github.com/s3ntin3l8/mullion-session-manager/issues/2174)) ([88b19af](https://github.com/s3ntin3l8/mullion-session-manager/commit/88b19af6a27423218b29a3a3b7ff1fb364ccaefa))
* **relay:** control relay so sessions on agent hosts can use the control surface ([#2213](https://github.com/s3ntin3l8/mullion-session-manager/issues/2213)) ([d710705](https://github.com/s3ntin3l8/mullion-session-manager/commit/d710705e0956712ace15fa3f81241b103797b72c))
* **sessions:** rendered scrollback for get_scrollback and session logs ([#2173](https://github.com/s3ntin3l8/mullion-session-manager/issues/2173)) ([affa8ef](https://github.com/s3ntin3l8/mullion-session-manager/commit/affa8ef0b9b6cc65d9ec163d93c5b249b0f2203b))
* **sessions:** support prompt_session for agy (HookAgentAdapter.submitPrompt) ([41a0f20](https://github.com/s3ntin3l8/mullion-session-manager/commit/41a0f20297901437fb1b437803255045ff3bd1df))
* **settings:** split and restyle integration settings ([#2166](https://github.com/s3ntin3l8/mullion-session-manager/issues/2166)) ([a403ffd](https://github.com/s3ntin3l8/mullion-session-manager/commit/a403ffd1bf1f78152baa99f303b90ff6b797f9a9))
* **skills:** apply the taskmaster-issues skill to every issue an agent files ([#2224](https://github.com/s3ntin3l8/mullion-session-manager/issues/2224)) ([748aab8](https://github.com/s3ntin3l8/mullion-session-manager/commit/748aab8dda3c5e04caa08d3be47a6806f413ad79))
* **uiux:** open the task drawer from a task notification click ([fa16e3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa16e3e03c689ddaf9684a560471c125f319eab3))
* **windows:** a bootstrap that installs Mullion with nothing installed beforehand ([#2198](https://github.com/s3ntin3l8/mullion-session-manager/issues/2198)) ([62793fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/62793fdd5385c8eb459fe0d4a96d295c0ee78826))
* **windows:** installer and per-user autostart task for a Windows agent host ([#2165](https://github.com/s3ntin3l8/mullion-session-manager/issues/2165)) ([9316432](https://github.com/s3ntin3l8/mullion-session-manager/commit/9316432b3d51159fbe5237b5752956c70cf6347b))
* **windows:** self-update for a Windows agent host ([#2169](https://github.com/s3ntin3l8/mullion-session-manager/issues/2169)) ([4d182b0](https://github.com/s3ntin3l8/mullion-session-manager/commit/4d182b035f6fd109d904eeb0025e28e5360691fd))


### Bug Fixes

* **devices:** start the adb server on the configured port and log failures ([#2157](https://github.com/s3ntin3l8/mullion-session-manager/issues/2157)) ([c7b3e7b](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7b3e7b5719479166fee8c6b10e4fe675e3e1b68))
* **github:** GitHub sidebar issue title search only matches the current page ([aacfa11](https://github.com/s3ntin3l8/mullion-session-manager/commit/aacfa11b75706cc13ab039af5d4560bdadd029bb))
* **github:** GitHub sidebar keeps a previous project's PR detail after a workspace switch ([10cffd2](https://github.com/s3ntin3l8/mullion-session-manager/commit/10cffd2c0e705915d990b87adbdee0fd5ce79828))
* guard worktree removal against live sessions ([#2158](https://github.com/s3ntin3l8/mullion-session-manager/issues/2158)) ([741f41c](https://github.com/s3ntin3l8/mullion-session-manager/commit/741f41cc208b69f85108d7903a1db3eff78fecf9))
* **sessions:** child-session supervision fixes ([#2171](https://github.com/s3ntin3l8/mullion-session-manager/issues/2171)) ([781f335](https://github.com/s3ntin3l8/mullion-session-manager/commit/781f33540fb447699874c408b5f196a0c6604cbe))
* **tasks:** clarify workflow approval actions and warnings ([#2159](https://github.com/s3ntin3l8/mullion-session-manager/issues/2159)) ([d32148e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d32148ed6848aa14994d63852a8d80929c301c31))
* **tasks:** drop the 'will not claim' badge promise for non-enforceable mappings ([ca0b105](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca0b1052c21c1f3478fda4aaee3eb5e051e7476e))
* **terminal:** don't answer terminal queries replayed from scrollback ([#2203](https://github.com/s3ntin3l8/mullion-session-manager/issues/2203)) ([77e507c](https://github.com/s3ntin3l8/mullion-session-manager/commit/77e507cbf98198f5d288880339e39d31402251cb))
* **uiux:** 'Follow active panel' does not persist across workspace switches ([105ae83](https://github.com/s3ntin3l8/mullion-session-manager/commit/105ae83b434a03a9d51b13c1def86d3f1b209065))

## [0.3.50](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.49...v0.3.50) (2026-10-27)


### Features

* **devices:** a macOS device scope, so the Android emulator panel works on macOS ([#2118](https://github.com/s3ntin3l8/mullion-session-manager/issues/2118)) ([8c62220](https://github.com/s3ntin3l8/mullion-session-manager/commit/8c62220fd95f859699c8a0d37d560d05195845dc))
* **devices:** enable physical Android devices on macOS ([#2114](https://github.com/s3ntin3l8/mullion-session-manager/issues/2114)) ([f1ce6c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/f1ce6c2a30c19deccd8b247db079e9fd7d6c68fc))
* **projects:** detect a project's checkout on other hosts, opt-in auto-fill of hostCwds ([#2090](https://github.com/s3ntin3l8/mullion-session-manager/issues/2090)) ([#2130](https://github.com/s3ntin3l8/mullion-session-manager/issues/2130)) ([c777df7](https://github.com/s3ntin3l8/mullion-session-manager/commit/c777df7905a1b8fc8049b3f0773f003ea2af86d1))
* **projects:** suggest and badge detected checkouts in Edit project, add the auto-detect setting ([#2090](https://github.com/s3ntin3l8/mullion-session-manager/issues/2090)) ([#2136](https://github.com/s3ntin3l8/mullion-session-manager/issues/2136)) ([9d5fba9](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d5fba90ab6f23b8936a95c0ea346d3f5a55ab54))
* **sessions:** let a coordinator project spawn children in other projects ([#2110](https://github.com/s3ntin3l8/mullion-session-manager/issues/2110)) ([#2113](https://github.com/s3ntin3l8/mullion-session-manager/issues/2113)) ([0646569](https://github.com/s3ntin3l8/mullion-session-manager/commit/0646569a60f9b15bc7ca9d3922a8ecadf1abce43))
* **settings:** lay out Models as a CLI x role grid ([#2109](https://github.com/s3ntin3l8/mullion-session-manager/issues/2109)) ([b7148cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/b7148ccd3d3756cab8967f305c1b6fe004193000))
* **tasks:** operator approval gate for workflow-file changes ([#2106](https://github.com/s3ntin3l8/mullion-session-manager/issues/2106)) ([f7e0395](https://github.com/s3ntin3l8/mullion-session-manager/commit/f7e0395a147946842f57add96aabf58c453f37a2))
* **tasks:** task workers push through Mullion's gated push, not their own credentials ([#2145](https://github.com/s3ntin3l8/mullion-session-manager/issues/2145)) ([de0dbd8](https://github.com/s3ntin3l8/mullion-session-manager/commit/de0dbd866e04c9b95724ebe0b36be34821db8a3e))
* **uiux:** show a held workflow approval on the board and notify once per head ([#2150](https://github.com/s3ntin3l8/mullion-session-manager/issues/2150)) ([9f3c055](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f3c055d5612421c9c7cc11aab361b11894d148e))
* **windows:** restrict Mullion's named pipes to the current user ([#2133](https://github.com/s3ntin3l8/mullion-session-manager/issues/2133)) ([d0da3e4](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0da3e4bae7c3a655810079dd7215fe294a30727))
* **windows:** serve the ssh-agent bridge as an MSYS socket for Git Bash sessions ([#2147](https://github.com/s3ntin3l8/mullion-session-manager/issues/2147)) ([ebf7734](https://github.com/s3ntin3l8/mullion-session-manager/commit/ebf773403fafe0b4dc5bda62beec40df692af5bc))


### Bug Fixes

* **devices:** an early scrcpy failure no longer crashes the whole backend ([#2144](https://github.com/s3ntin3l8/mullion-session-manager/issues/2144)) ([2419cb9](https://github.com/s3ntin3l8/mullion-session-manager/commit/2419cb989d5804c02816ef526352ad287c57bd54))
* **devices:** screenshot action returns a bare PNG on multi-display devices ([#2142](https://github.com/s3ntin3l8/mullion-session-manager/issues/2142)) ([a09098a](https://github.com/s3ntin3l8/mullion-session-manager/commit/a09098af6023c9e3a801381165ce12e7e16f6547))
* **dock:** Reset pane sizes ignores hidden groups ([#2119](https://github.com/s3ntin3l8/mullion-session-manager/issues/2119)) ([7dbf75d](https://github.com/s3ntin3l8/mullion-session-manager/commit/7dbf75d2e6548a892285d811d603543299ea3f1d))
* **github:** classify a permanent push 403 and show which App permissions are missing ([#2141](https://github.com/s3ntin3l8/mullion-session-manager/issues/2141)) ([f861459](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8614597c4f74c64887c565f0b7045d2e9fd4b31))
* **github:** release PR handling in the GitHub panel ([#2101](https://github.com/s3ntin3l8/mullion-session-manager/issues/2101)) ([86ddf6d](https://github.com/s3ntin3l8/mullion-session-manager/commit/86ddf6d0efaab3d42fee2bdcecd9bd8abf1133de))
* **storage:** find the real opencode holder, count all Docker build cache, add more caches and a space report ([#2097](https://github.com/s3ntin3l8/mullion-session-manager/issues/2097)) ([7f73217](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f73217478be2d3c43ecb297102f2ff0bae04f20))
* **tasks:** end reviewing tasks whose PR closed or whose rebase emptied the branch ([#2138](https://github.com/s3ntin3l8/mullion-session-manager/issues/2138)) ([2403967](https://github.com/s3ntin3l8/mullion-session-manager/commit/2403967ab10b507873e0ed8a38d507aeb51f835e))
* **windows:** install better-sqlite3 from its prebuild, no C++ build tools ([#2128](https://github.com/s3ntin3l8/mullion-session-manager/issues/2128)) ([2130908](https://github.com/s3ntin3l8/mullion-session-manager/commit/2130908498db3c343dae4f744867736369982d71))

## [0.3.49](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.48...v0.3.49) (2026-10-27)


### Features

* **dock:** detect a dev-server port conflict before launch and surface EADDRINUSE ([e4e998f](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4e998f8c7761dd5385ee67eddffe6144db81fde))
* **dock:** offer and show a detected dev-server port for dock sessions ([1c28168](https://github.com/s3ntin3l8/mullion-session-manager/commit/1c28168d1916ccbaa1d27ff4a29830c3f7e7d739))
* **git:** guarded checkout/create/rebase, update-branch, non-Actions checks, ws unsubscribe ([#2060](https://github.com/s3ntin3l8/mullion-session-manager/issues/2060)) ([3229f32](https://github.com/s3ntin3l8/mullion-session-manager/commit/3229f32dfd1605549fea473b199b66e6489bcfb4))
* **github:** reply, resolve, comment and review from the sidebar ([#2055](https://github.com/s3ntin3l8/mullion-session-manager/issues/2055)) ([066b785](https://github.com/s3ntin3l8/mullion-session-manager/commit/066b7855da981c8098ab1361fa9bc5d2e1e0e21c))
* **github:** task chip opens the task; session review-gate badge ([#2051](https://github.com/s3ntin3l8/mullion-session-manager/issues/2051)) ([1e29600](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e29600148b74d41caa991ae9487248d02bb9007))
* **previews:** branch-scoped previews for branches and PRs ([#2096](https://github.com/s3ntin3l8/mullion-session-manager/issues/2096)) ([b678eef](https://github.com/s3ntin3l8/mullion-session-manager/commit/b678eef58fcb1ada8a3a918368ec89585e3dc0f2))
* **runway:** model-aware opencode quota targets in the provider map ([#2067](https://github.com/s3ntin3l8/mullion-session-manager/issues/2067)) ([9d32cf7](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d32cf773f8e8141b322145d10b3e67484671994)), closes [#2054](https://github.com/s3ntin3l8/mullion-session-manager/issues/2054)
* **tasks:** approve with suggestions — apply them once, without another review ([#2029](https://github.com/s3ntin3l8/mullion-session-manager/issues/2029)) ([#2044](https://github.com/s3ntin3l8/mullion-session-manager/issues/2044)) ([68b691e](https://github.com/s3ntin3l8/mullion-session-manager/commit/68b691e73f0b30c14a1896d75b588bc690643c43))
* **tasks:** default round cap of 10, unlimited opt-in, and a stall guard ([#2042](https://github.com/s3ntin3l8/mullion-session-manager/issues/2042)) ([#2063](https://github.com/s3ntin3l8/mullion-session-manager/issues/2063)) ([66d9a6f](https://github.com/s3ntin3l8/mullion-session-manager/commit/66d9a6fc77caf7571dc7a37896b6949b5bf47c07))
* **tasks:** keep the approval across a CI fix and an approved review's comments ([#2043](https://github.com/s3ntin3l8/mullion-session-manager/issues/2043)) ([#2078](https://github.com/s3ntin3l8/mullion-session-manager/issues/2078)) ([c257c94](https://github.com/s3ntin3l8/mullion-session-manager/commit/c257c944760323a60f9894d14930b9a807a5131e))
* **ui:** add the MiniMax logo for mcode ([#2048](https://github.com/s3ntin3l8/mullion-session-manager/issues/2048)) ([3bb6fb2](https://github.com/s3ntin3l8/mullion-session-manager/commit/3bb6fb2b3b437aebb4a319c01af9fe89ad292da7))
* **ui:** list kept isolated-session worktrees in Settings → Storage ([#2053](https://github.com/s3ntin3l8/mullion-session-manager/issues/2053)) ([8b3611c](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b3611c726a66aa535641369eb3df0f9aa5b7f34))
* **windows:** map local IPC endpoints to named pipes on Windows ([#2068](https://github.com/s3ntin3l8/mullion-session-manager/issues/2068)) ([2eb57eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/2eb57eb0b067372ff215445a1c952eba23b78f18))
* **windows:** run sessions in Git Bash; clear symlink and self-update errors ([#2087](https://github.com/s3ntin3l8/mullion-session-manager/issues/2087)) ([ed84ccb](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed84ccbed926abbf58350601c182eaf2637505c9))
* **windows:** run sessions on Windows through a pty-host master ([#2077](https://github.com/s3ntin3l8/mullion-session-manager/issues/2077)) ([c3d0c1d](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3d0c1d94a4cea83717690f704beac262325eca2))
* **worktrees:** off-convention nudge, orphan report, conventions notice ([#2061](https://github.com/s3ntin3l8/mullion-session-manager/issues/2061)) ([5e86385](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e86385f82a394b35da64c13b1d92dbf899803b8))


### Bug Fixes

* **github:** render the pinned review's body as prose, not Markdown source ([#2056](https://github.com/s3ntin3l8/mullion-session-manager/issues/2056)) ([05d353d](https://github.com/s3ntin3l8/mullion-session-manager/commit/05d353d58893d4849e57a34ea7e1048b26500257))
* **hooks:** pre-trust a fresh worktree for Claude Code children ([#2091](https://github.com/s3ntin3l8/mullion-session-manager/issues/2091)) ([#2095](https://github.com/s3ntin3l8/mullion-session-manager/issues/2095)) ([c5cd71b](https://github.com/s3ntin3l8/mullion-session-manager/commit/c5cd71b59e5048299cdc3df34ac4c7c4f44d67c5))
* **review-relay:** name the head commit and the follow-up range in the dispatch message ([29431d2](https://github.com/s3ntin3l8/mullion-session-manager/commit/29431d2cbfe41fdef01b27b487bda00f332848e3))
* **review-relay:** read ledger markers on force-pushed heads (s3ntin3l8/.github[#136](https://github.com/s3ntin3l8/mullion-session-manager/issues/136)) ([#2089](https://github.com/s3ntin3l8/mullion-session-manager/issues/2089)) ([e8b46fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/e8b46fb9edb728e1ded27c55f3854a3325767ca6))
* **runway:** make the provider map configurable, report unmapped providers, verify default ids ([#2062](https://github.com/s3ntin3l8/mullion-session-manager/issues/2062)) ([808a79f](https://github.com/s3ntin3l8/mullion-session-manager/commit/808a79fa2c21820290b5d7a1b522bb7a2e915225)), closes [#1841](https://github.com/s3ntin3l8/mullion-session-manager/issues/1841)
* **system-stats:** the StatsDependencies seam types fs.stat/fs.statfs as the OVERLOADED Node APIs, so no double can satisfy it ([b4d510a](https://github.com/s3ntin3l8/mullion-session-manager/commit/b4d510a5f08cbe66f12ad5031545b74b09e30f2e)), closes [#1916](https://github.com/s3ntin3l8/mullion-session-manager/issues/1916)
* **ui:** clearing the Dev server field in Edit Project does not save ([e816cc2](https://github.com/s3ntin3l8/mullion-session-manager/commit/e816cc2d4018d0d3561f09c1ff442160a43d9016))
* **ui:** detectedDevServerPort goes stale because the projects list is never re-polled ([eb8636b](https://github.com/s3ntin3l8/mullion-session-manager/commit/eb8636b58b77b96076917c7ccf71a6a189904230))
* **uiux:** the command palette's "Launch in" target follows the active pane's project ([be04e2d](https://github.com/s3ntin3l8/mullion-session-manager/commit/be04e2d063a4615db3c5bc468b92b5fc4b3c7697))

## [0.3.48](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.47...v0.3.48) (2026-10-26)


### Features

* **api:** Mullion links on git/github data ([#1987](https://github.com/s3ntin3l8/mullion-session-manager/issues/1987)) ([#2008](https://github.com/s3ntin3l8/mullion-session-manager/issues/2008)) ([23892af](https://github.com/s3ntin3l8/mullion-session-manager/commit/23892af357cb8818d4bfe67fbcd83e652674933b))
* **dock:** balance panes after drag-to-split, with a toggle and a both-axes reset ([#2022](https://github.com/s3ntin3l8/mullion-session-manager/issues/2022)) ([d8c7530](https://github.com/s3ntin3l8/mullion-session-manager/commit/d8c7530c716653ac797d230d1bbc74892c0d229d))
* **files:** notice changes on disk in an open file, and show git status in the trees ([#2002](https://github.com/s3ntin3l8/mullion-session-manager/issues/2002)) ([2f53043](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f53043a9af01c2c634676f76020d104709ea5ea))
* **files:** session-rooted sidebar, row menu, drag to move and into sessions ([#1984](https://github.com/s3ntin3l8/mullion-session-manager/issues/1984)) ([8637823](https://github.com/s3ntin3l8/mullion-session-manager/commit/863782361c65cfda3ce7f0511c0fe25203a8d289))
* **files:** streamed upload/download, folder upload, binary preview ([08288e0](https://github.com/s3ntin3l8/mullion-session-manager/commit/08288e0620b4c08f58f27e9bb38f9be25abf73db))
* **git:** history and commit detail on remote-host projects ([#1969](https://github.com/s3ntin3l8/mullion-session-manager/issues/1969)) ([#1993](https://github.com/s3ntin3l8/mullion-session-manager/issues/1993)) ([75f0205](https://github.com/s3ntin3l8/mullion-session-manager/commit/75f02054f7c9b68f618b0fce780e0c1cffb66ddb))
* **git:** History rail view and graph layout fix ([#1973](https://github.com/s3ntin3l8/mullion-session-manager/issues/1973)) ([#2013](https://github.com/s3ntin3l8/mullion-session-manager/issues/2013)) ([2b0db67](https://github.com/s3ntin3l8/mullion-session-manager/commit/2b0db678ad6705746fc7109b6fe99eb3f43c3701))
* **github:** cached client data layer with prefetch ([#1970](https://github.com/s3ntin3l8/mullion-session-manager/issues/1970)) ([5415f5e](https://github.com/s3ntin3l8/mullion-session-manager/commit/5415f5e78c8586f74a401ab21ad875f707ae2cf5))
* **github:** issues share the PR row and detail grammar ([#1975](https://github.com/s3ntin3l8/mullion-session-manager/issues/1975)) ([ca67e6d](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca67e6d5fcc07878eada950509ce0006c8c214da))
* **github:** seed the issue detail's Queued state from the task status ([5e06977](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e069775787bbe10df926c7c4533dfb9f97c8f6a))
* **github:** status-first PR list and detail ([#1974](https://github.com/s3ntin3l8/mullion-session-manager/issues/1974)) ([#2021](https://github.com/s3ntin3l8/mullion-session-manager/issues/2021)) ([1af052b](https://github.com/s3ntin3l8/mullion-session-manager/commit/1af052ba0d0197fabbc8cc32778828f739d60647))
* **git:** Source Control rail view with branch drilldown and prune ([#1972](https://github.com/s3ntin3l8/mullion-session-manager/issues/1972)) ([#2017](https://github.com/s3ntin3l8/mullion-session-manager/issues/2017)) ([f363393](https://github.com/s3ntin3l8/mullion-session-manager/commit/f363393da5db325577e72c005a0607d9a3d9d093))
* **git:** squash-aware merged detection, branch detail and local prune ([#1968](https://github.com/s3ntin3l8/mullion-session-manager/issues/1968)) ([2142ace](https://github.com/s3ntin3l8/mullion-session-manager/commit/2142acee3268c360494e4e38004f6cad26c4b4cd))
* **hosts:** edit a remote agent's project roots from the config dialog ([#2000](https://github.com/s3ntin3l8/mullion-session-manager/issues/2000)) ([8875dfb](https://github.com/s3ntin3l8/mullion-session-manager/commit/8875dfb396cdb682fc7ff3437d1a717900191fa0))
* **previews:** derive a preview's branch from the session serving it ([#2007](https://github.com/s3ntin3l8/mullion-session-manager/issues/2007)) ([#2014](https://github.com/s3ntin3l8/mullion-session-manager/issues/2014)) ([085d22a](https://github.com/s3ntin3l8/mullion-session-manager/commit/085d22a1c57c4afde8cb02287b73f0f32ed46adc))
* **projects:** edit a project's paths on other hosts in the UI ([#1985](https://github.com/s3ntin3l8/mullion-session-manager/issues/1985)) ([0262227](https://github.com/s3ntin3l8/mullion-session-manager/commit/0262227d74448763441b2440469ab58674bc4d96))
* **review-relay:** apply suggestions after an approval without another review round ([#2034](https://github.com/s3ntin3l8/mullion-session-manager/issues/2034)) ([6f1cb4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f1cb4afab165e46560fe8b15171799c10cd0ee8))
* **sessions:** prompt --wait for a child on another host ([#2001](https://github.com/s3ntin3l8/mullion-session-manager/issues/2001)) ([74d858b](https://github.com/s3ntin3l8/mullion-session-manager/commit/74d858b2f43dc1f3aabc76b5ad91bfa5a4f1dc1e))
* **sessions:** reclaim the worktree of an isolated session after it ends ([#2027](https://github.com/s3ntin3l8/mullion-session-manager/issues/2027)) ([cc3a8a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc3a8a019487fdc3b72806d676be7924dc0ab7d2))
* **tasks:** a task can require a platform or host ([#2005](https://github.com/s3ntin3l8/mullion-session-manager/issues/2005)) ([7d1a0ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/7d1a0aeed8436039acf62d4d03d66128811555f7))
* **tasks:** show why a queued task is not dispatching, and hold one waiting for its host ([#2041](https://github.com/s3ntin3l8/mullion-session-manager/issues/2041)) ([2177ded](https://github.com/s3ntin3l8/mullion-session-manager/commit/2177ded4204b543538eb1e5a128b915c37cc30ef))
* **ui:** deep links, palette, shortcuts and workspace scoping ([#1989](https://github.com/s3ntin3l8/mullion-session-manager/issues/1989)) ([#2023](https://github.com/s3ntin3l8/mullion-session-manager/issues/2023)) ([269b7b0](https://github.com/s3ntin3l8/mullion-session-manager/commit/269b7b076ae11d8af5590618060b12f7cadcc28b))
* **ui:** Mullion links index and shared session/task components ([#1988](https://github.com/s3ntin3l8/mullion-session-manager/issues/1988)) ([#2012](https://github.com/s3ntin3l8/mullion-session-manager/issues/2012)) ([17abe42](https://github.com/s3ntin3l8/mullion-session-manager/commit/17abe422b9fcb449a3fd38b7f0653390bea9ee55))
* **ui:** semantic status tokens and sidebar kit ([#1971](https://github.com/s3ntin3l8/mullion-session-manager/issues/1971)) ([cec999b](https://github.com/s3ntin3l8/mullion-session-manager/commit/cec999bc40a60f6fa44e5206c246c9579f080780))
* **uiux:** a skeleton loading primitive ([#1885](https://github.com/s3ntin3l8/mullion-session-manager/issues/1885)) ([db76561](https://github.com/s3ntin3l8/mullion-session-manager/commit/db76561b4b226e98971e002d6dc092f2d95b018a))
* **uiux:** list blocked tasks in the sidebar ([#1891](https://github.com/s3ntin3l8/mullion-session-manager/issues/1891)) ([a747016](https://github.com/s3ntin3l8/mullion-session-manager/commit/a747016eec0921396f646753ccb60684196cbfad))
* **uiux:** list keyboard shortcuts from the bindings that fire them ([#1887](https://github.com/s3ntin3l8/mullion-session-manager/issues/1887)) ([a9c82e1](https://github.com/s3ntin3l8/mullion-session-manager/commit/a9c82e113d5946ad3585eb51b0ee931e52ab2ff2))
* **uiux:** make the command palette a uniform global launcher ([#1879](https://github.com/s3ntin3l8/mullion-session-manager/issues/1879)) ([c6d7854](https://github.com/s3ntin3l8/mullion-session-manager/commit/c6d78540fa796a4dee9d288112c98d7f71e9c66a))
* **uiux:** scope the sidebar project tree to the active workspace ([#1877](https://github.com/s3ntin3l8/mullion-session-manager/issues/1877)) ([cc9809b](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc9809bd98039240bcb66d7f31f7fe6674a8b5dd))
* **uiux:** show host status next to the host name ([#1892](https://github.com/s3ntin3l8/mullion-session-manager/issues/1892)) ([47d1d09](https://github.com/s3ntin3l8/mullion-session-manager/commit/47d1d0944e46a3cc9463831d035f2c6ed2cd36c1))


### Bug Fixes

* **dock:** keep floating panels above the dock and suggest package.json monitors ([#1983](https://github.com/s3ntin3l8/mullion-session-manager/issues/1983)) ([7accad7](https://github.com/s3ntin3l8/mullion-session-manager/commit/7accad709c910046158a837ecdb39a5a2dad7869))
* **files:** transfer follow-ups — stalled hops, shared upload hook, stale-batch guard ([#1998](https://github.com/s3ntin3l8/mullion-session-manager/issues/1998)) ([c3d1aa2](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3d1aa279449e79ecc9222ad83e92c11accb8b0e))
* **github:** count every review and fold relay state into review status ([#1967](https://github.com/s3ntin3l8/mullion-session-manager/issues/1967)) ([#2015](https://github.com/s3ntin3l8/mullion-session-manager/issues/2015)) ([209df52](https://github.com/s3ntin3l8/mullion-session-manager/commit/209df528683c3d9fe5a7e6ce7c735be97a9167e6))
* **github:** PR status cache never goes blank ([#1966](https://github.com/s3ntin3l8/mullion-session-manager/issues/1966)) ([#1999](https://github.com/s3ntin3l8/mullion-session-manager/issues/1999)) ([5fd2f7a](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fd2f7a4c6e0f753db9465ec93497f018d845ef0))
* **models:** never export a model alias as ANTHROPIC_DEFAULT_HAIKU_MODEL ([#2032](https://github.com/s3ntin3l8/mullion-session-manager/issues/2032)) ([#2035](https://github.com/s3ntin3l8/mullion-session-manager/issues/2035)) ([4de455c](https://github.com/s3ntin3l8/mullion-session-manager/commit/4de455ca4d8395a25891b7178c9d6e7b4e130e0d))
* **review-relay:** close the in-flight marker when the run finishes ([#2031](https://github.com/s3ntin3l8/mullion-session-manager/issues/2031)) ([0adecfe](https://github.com/s3ntin3l8/mullion-session-manager/commit/0adecfe00da1f439d6d728b3efe6f56331425b44))
* **review:** resolve the session's branch from its live cwd ([#1991](https://github.com/s3ntin3l8/mullion-session-manager/issues/1991)) ([1203d6d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1203d6d66e8878e782636295b53c38972c7c9fd2))
* **sessions:** promote a session on the host its worktree is cut on ([#1992](https://github.com/s3ntin3l8/mullion-session-manager/issues/1992)) ([6370f46](https://github.com/s3ntin3l8/mullion-session-manager/commit/6370f46abecf9f245b8a7ab3e701bce250fd722d))
* **sessions:** say when a host answered with an error, not that it is unreachable ([#2040](https://github.com/s3ntin3l8/mullion-session-manager/issues/2040)) ([6f172e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f172e77ea678629b9bffbec1ea88dd637600501))
* **tasks:** resolve a task's base SHA on the host its worktree is cut on ([#1996](https://github.com/s3ntin3l8/mullion-session-manager/issues/1996)) ([60801fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/60801fd65106fd55882276fd9ab7084d6a15b3d6))
* **test:** vitest runs leak real systemd scopes (973 orphaned crs-session scopes, spawn failures) ([7f5687e](https://github.com/s3ntin3l8/mullion-session-manager/commit/7f5687ec463cf13fb61dbc0a51deba396443c4ed))
* **uiux:** keep an ended session's status label above 3:1 ([#1886](https://github.com/s3ntin3l8/mullion-session-manager/issues/1886)) ([e9853b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/e9853b6357b16860d133ce9f8d1933b369b09cb8))
* **uiux:** restore focus after a palette-initiated navigation ([#1884](https://github.com/s3ntin3l8/mullion-session-manager/issues/1884)) ([f335709](https://github.com/s3ntin3l8/mullion-session-manager/commit/f335709e4a1be415d00a5999e6a7d3bc570ba0ce))
* **uiux:** the inactive row's drag handle painted at 1.88:1 ([#1908](https://github.com/s3ntin3l8/mullion-session-manager/issues/1908)) ([a1204a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/a1204a0dc3967ef71e995711e609b3f58285e7ec))
* **worktrees:** one place for agent worktrees ([#1980](https://github.com/s3ntin3l8/mullion-session-manager/issues/1980)) ([6f8792d](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f8792d9b1d0e2e83820645b249cf1f017ececa2))

## [0.3.47](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.46...v0.3.47) (2026-10-25)


### Features

* **files:** icon save/discard and config-file highlighting ([#1961](https://github.com/s3ntin3l8/mullion-session-manager/issues/1961)) ([3a7550f](https://github.com/s3ntin3l8/mullion-session-manager/commit/3a7550fc447c3d39a18cd0dc28c6b10df9909603))
* **sessions:** prompt and wait_for_output a child on another host ([#1963](https://github.com/s3ntin3l8/mullion-session-manager/issues/1963)) ([37b3271](https://github.com/s3ntin3l8/mullion-session-manager/commit/37b3271e00436d63cff7b9cbacb609a0b73deef3))
* **sessions:** spawn a child on a chosen host or platform ([#1960](https://github.com/s3ntin3l8/mullion-session-manager/issues/1960)) ([e5c7c10](https://github.com/s3ntin3l8/mullion-session-manager/commit/e5c7c10d9d0d1f25b5227d004a254d5dfc53941e))


### Bug Fixes

* **bundle-sync:** self-heal a CLI missing from the manifest; isolate tests from the real HOME ([#1946](https://github.com/s3ntin3l8/mullion-session-manager/issues/1946)) ([4c936b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/4c936b936fdc7e8623d368b763f4e46190bc9ce5)), closes [#1944](https://github.com/s3ntin3l8/mullion-session-manager/issues/1944)
* **uiux:** the two collapsible section headers are keyboard-operable ([#1893](https://github.com/s3ntin3l8/mullion-session-manager/issues/1893)) ([#1938](https://github.com/s3ntin3l8/mullion-session-manager/issues/1938)) ([3af12c5](https://github.com/s3ntin3l8/mullion-session-manager/commit/3af12c5a5efe2e63e737028732052c48a85393f3))

## [0.3.46](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.45...v0.3.46) (2026-10-25)


### Features

* **git-panel:** check whether a project's clone is whole (read-only) ([#1900](https://github.com/s3ntin3l8/mullion-session-manager/issues/1900)) ([dff540e](https://github.com/s3ntin3l8/mullion-session-manager/commit/dff540ea8972c95d68d692f869736532c798c7ee))
* **git-panel:** offer the clone repair, as a confirmed action ([#1906](https://github.com/s3ntin3l8/mullion-session-manager/issues/1906)) ([0aa7a60](https://github.com/s3ntin3l8/mullion-session-manager/commit/0aa7a607d7a748b83aa43f69f1c926e56598139d))
* **hosts:** place the session, and the worktree, on the host that was chosen ([#1724](https://github.com/s3ntin3l8/mullion-session-manager/issues/1724)) ([#1850](https://github.com/s3ntin3l8/mullion-session-manager/issues/1850)) ([d91778e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d91778e783d6d2d435a39553251f14c168773cd1))
* **hosts:** say WHY a session is on the host it is on ([#1852](https://github.com/s3ntin3l8/mullion-session-manager/issues/1852)) ([#1905](https://github.com/s3ntin3l8/mullion-session-manager/issues/1905)) ([c9649e5](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9649e58a3450b09ba5ad5ff7132584501f7aa1a))
* **uiux:** a11y and contrast pass ([#1895](https://github.com/s3ntin3l8/mullion-session-manager/issues/1895)) ([1083849](https://github.com/s3ntin3l8/mullion-session-manager/commit/10838495d688940cc89d772ed674ce12b7f9d5db))
* **uiux:** phone-tier navigation parity (command palette + settings search) ([#1930](https://github.com/s3ntin3l8/mullion-session-manager/issues/1930)) ([b19704b](https://github.com/s3ntin3l8/mullion-session-manager/commit/b19704b69e978779771687607b936d231c6ace66))


### Bug Fixes

* **ci:** the patch-coverage fallback counts type and interface bodies as executable lines ([#1901](https://github.com/s3ntin3l8/mullion-session-manager/issues/1901)) ([bde3aa4](https://github.com/s3ntin3l8/mullion-session-manager/commit/bde3aa4c7451618e5ac3cb8ac807f0f52ddb29c0))
* **deploy:** wait for a launchd label to unload before bootstrapping it back ([#1936](https://github.com/s3ntin3l8/mullion-session-manager/issues/1936)) ([ee4c54c](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee4c54c5fa5a40115433482ac7b4a86e1173e99f))
* **git:** never trigger the background gc in a user's clone ([#1851](https://github.com/s3ntin3l8/mullion-session-manager/issues/1851)) ([#1874](https://github.com/s3ntin3l8/mullion-session-manager/issues/1874)) ([c0f11bd](https://github.com/s3ntin3l8/mullion-session-manager/commit/c0f11bd41dccf9fb4748c8db3d609347875c28fa))
* **review-relay:** cap a marker's pairing window; align the ledger name and reviewer login with the workflow ([#1937](https://github.com/s3ntin3l8/mullion-session-manager/issues/1937)) ([27faf92](https://github.com/s3ntin3l8/mullion-session-manager/commit/27faf924869bf9b3720941628fcc73d7441f3d2e))
* **review-relay:** only the reviewer's own comment counts as the triage reply ([#1873](https://github.com/s3ntin3l8/mullion-session-manager/issues/1873)) ([e4528c0](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4528c06a0ee8216160ebfd0e7c28ece654075c0)), closes [#1847](https://github.com/s3ntin3l8/mullion-session-manager/issues/1847)
* **review-relay:** pair a ledger marker only with a review from its own run ([#1929](https://github.com/s3ntin3l8/mullion-session-manager/issues/1929)) ([e5f1491](https://github.com/s3ntin3l8/mullion-session-manager/commit/e5f149133952106bfaf3da95ef807978288d79cf))
* **review-relay:** read the reviewed commit from the ledger, not reviews[].commit_id ([#1922](https://github.com/s3ntin3l8/mullion-session-manager/issues/1922)) ([94d495a](https://github.com/s3ntin3l8/mullion-session-manager/commit/94d495a4a3981bae2bd75c4b668f6c0f1c4ee6df))
* **uiux:** confirm irreversible actions and guard double submits ([#1898](https://github.com/s3ntin3l8/mullion-session-manager/issues/1898)) ([5235aa7](https://github.com/s3ntin3l8/mullion-session-manager/commit/5235aa7d59c8b1be3e7349bc6f637423fe52732b))
* **uiux:** findSessionWorkspace picks an arbitrary workspace when a session is in several ([#1923](https://github.com/s3ntin3l8/mullion-session-manager/issues/1923)) ([227eb7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/227eb7dcaba2a149f9280ce8b13c9d65a5e78a92))
* **uiux:** NotificationBell's trigger names what it opens ([#1934](https://github.com/s3ntin3l8/mullion-session-manager/issues/1934)) ([68a1816](https://github.com/s3ntin3l8/mullion-session-manager/commit/68a1816986764c992d58c4549de5d20faea505f1))
* **uiux:** surface failures instead of swallowing them ([#1897](https://github.com/s3ntin3l8/mullion-session-manager/issues/1897)) ([6b9c951](https://github.com/s3ntin3l8/mullion-session-manager/commit/6b9c9513c5dacec296c2d000a3c0a402244a10c0))
* **uiux:** the Dock's availability must match its configurability ([#1927](https://github.com/s3ntin3l8/mullion-session-manager/issues/1927)) ([31996f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/31996f0cfcd55095dc16d35c828ae0d18d09df7b))
* **uiux:** the phone tier's cross-workspace session swap is invisible and unreversible ([#1926](https://github.com/s3ntin3l8/mullion-session-manager/issues/1926)) ([70915d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/70915d7a991910084b7b3635b213dba693304a5b))
* **uiux:** the review-relay section uses the shared relative-time formatter ([#1935](https://github.com/s3ntin3l8/mullion-session-manager/issues/1935)) ([ea99eb1](https://github.com/s3ntin3l8/mullion-session-manager/commit/ea99eb1a2eb45f1133275383f1cee47d44340655))
* **uiux:** the sidebar's Projects header states the session count ([#1933](https://github.com/s3ntin3l8/mullion-session-manager/issues/1933)) ([d6f66cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/d6f66cca1bc839414de6cbae1476a6d63c315e7e))

## [0.3.45](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.44...v0.3.45) (2026-10-24)


### Features

* **agents:** honour a model on a project's reviewer subagent for opencode ([#1808](https://github.com/s3ntin3l8/mullion-session-manager/issues/1808)) ([a842a96](https://github.com/s3ntin3l8/mullion-session-manager/commit/a842a9658aece4cf05a1556925bb7971fe1c6947))
* **agent:** sleep/wake resilience for macOS agents ([#1719](https://github.com/s3ntin3l8/mullion-session-manager/issues/1719)) ([73d4b46](https://github.com/s3ntin3l8/mullion-session-manager/commit/73d4b46a89036c4c7efe304a411478251080c365))
* **deploy:** ship the installer in the release tarball so a macOS install needs no clone ([#1864](https://github.com/s3ntin3l8/mullion-session-manager/issues/1864)) ([#1869](https://github.com/s3ntin3l8/mullion-session-manager/issues/1869)) ([45395b3](https://github.com/s3ntin3l8/mullion-session-manager/commit/45395b3beac0c1824c11c98464da1a40e5af1888))
* **devices:** gate the Android device panel off on macOS — macOS primary support ([#1720](https://github.com/s3ntin3l8/mullion-session-manager/issues/1720)) ([4b5b0e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/4b5b0e316ed991674f9ba0f479e926fb63d774aa))
* **hooks:** surface the turn source so a machine-injected turn is distinguishable from a user's ([#1813](https://github.com/s3ntin3l8/mullion-session-manager/issues/1813)) ([756280d](https://github.com/s3ntin3l8/mullion-session-manager/commit/756280d62ff7c7a0756fb19021bb59d82d8b6739))
* **hosts:** a host can be parked, so it takes no new work ([#1725](https://github.com/s3ntin3l8/mullion-session-manager/issues/1725)) ([#1858](https://github.com/s3ntin3l8/mullion-session-manager/issues/1858)) ([15cfc03](https://github.com/s3ntin3l8/mullion-session-manager/commit/15cfc0352a1bf4a5799b906e8375c0a937a249fb))
* **hosts:** a placement policy that can pick a host ([#1723](https://github.com/s3ntin3l8/mullion-session-manager/issues/1723)) ([#1837](https://github.com/s3ntin3l8/mullion-session-manager/issues/1837)) ([2bcded9](https://github.com/s3ntin3l8/mullion-session-manager/commit/2bcded9dbee9ab0d3dbf629a941b8f01340f070f))
* **hosts:** say which host a session is on, and never call a sleeping host dead ([#1727](https://github.com/s3ntin3l8/mullion-session-manager/issues/1727)) ([#1861](https://github.com/s3ntin3l8/mullion-session-manager/issues/1861)) ([df5186a](https://github.com/s3ntin3l8/mullion-session-manager/commit/df5186aa199d84d034fa6dd0e0210d6146f46011))
* **hosts:** the agent reports its platform and its capacity ([#1721](https://github.com/s3ntin3l8/mullion-session-manager/issues/1721)) ([#1817](https://github.com/s3ntin3l8/mullion-session-manager/issues/1817)) ([ecbc228](https://github.com/s3ntin3l8/mullion-session-manager/commit/ecbc228af7616b190038627d2619c9a3bbca0508))
* **hosts:** the fleet UI — capacity, the placement choice, and the reason ([#1726](https://github.com/s3ntin3l8/mullion-session-manager/issues/1726)) ([#1856](https://github.com/s3ntin3l8/mullion-session-manager/issues/1856)) ([cc68134](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc681344eed48bfcb20d51818f334215fa932716))
* **mcode:** mcode sessions reach Mullion's own MCP server ([#1783](https://github.com/s3ntin3l8/mullion-session-manager/issues/1783)) ([#1832](https://github.com/s3ntin3l8/mullion-session-manager/issues/1832)) ([f6b50ed](https://github.com/s3ntin3l8/mullion-session-manager/commit/f6b50ed3351a8ab71beb84f96ebf77067b9b33ae))
* **models:** a per-CLI model catalog for mcode ([#1784](https://github.com/s3ntin3l8/mullion-session-manager/issues/1784)) ([#1828](https://github.com/s3ntin3l8/mullion-session-manager/issues/1828)) ([7dd6739](https://github.com/s3ntin3l8/mullion-session-manager/commit/7dd6739bf59f144f51371fc34553519d99fe8307))
* **review-relay:** pick the review model from Hermes' model options ([#1863](https://github.com/s3ntin3l8/mullion-session-manager/issues/1863)) ([43b843d](https://github.com/s3ntin3l8/mullion-session-manager/commit/43b843d95b92e2d25dc7546a624a7590cc061b69)), closes [#1775](https://github.com/s3ntin3l8/mullion-session-manager/issues/1775)
* **sessions:** let a session-scoped spawn_child inherit the parent's permissions ([#1812](https://github.com/s3ntin3l8/mullion-session-manager/issues/1812)) ([c699955](https://github.com/s3ntin3l8/mullion-session-manager/commit/c6999555e95678ff6d15f82a252512f084fee600))
* **sessions:** the host a session lives on is the session's own ([#1722](https://github.com/s3ntin3l8/mullion-session-manager/issues/1722)) ([#1830](https://github.com/s3ntin3l8/mullion-session-manager/issues/1830)) ([95583dd](https://github.com/s3ntin3l8/mullion-session-manager/commit/95583ddf428ca9ca87c8db146703f2aaac76871f))
* **task-master:** don't claim a task onto an agent whose provider is out of quota ([#1825](https://github.com/s3ntin3l8/mullion-session-manager/issues/1825)) ([0ebfd91](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ebfd9113e698a2ceb97330ec07a163e11caa8fa))


### Bug Fixes

* **agent-detect:** pick up PATH entries from the user's interactive rc files ([#1827](https://github.com/s3ntin3l8/mullion-session-manager/issues/1827)) ([fe0847b](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe0847bda3287bf32d06bfb0a1243c0151d413cf))
* **codex:** classify provider failures so a Codex worker can report rate_limit ([#1797](https://github.com/s3ntin3l8/mullion-session-manager/issues/1797)) ([457e751](https://github.com/s3ntin3l8/mullion-session-manager/commit/457e7519ba10e3a9b8d3f72742f97c0e9df0eb38))
* **frontend:** rename the lane helpers so the frontend builds on macOS ([#1811](https://github.com/s3ntin3l8/mullion-session-manager/issues/1811)) ([c56aa96](https://github.com/s3ntin3l8/mullion-session-manager/commit/c56aa96a3aeb9e3e5b01313771fc807352d34ea0))
* **git:** make a shared clone safe for concurrent agents, and repair it if it breaks ([#1836](https://github.com/s3ntin3l8/mullion-session-manager/issues/1836)) ([#1853](https://github.com/s3ntin3l8/mullion-session-manager/issues/1853)) ([33009f1](https://github.com/s3ntin3l8/mullion-session-manager/commit/33009f1d2372ed7fadd4ba38450ab86c783b2f7f))
* **mcode:** a CODEX-format plugin so mcode stops asking what Mullion already approved ([#1814](https://github.com/s3ntin3l8/mullion-session-manager/issues/1814)) ([#1829](https://github.com/s3ntin3l8/mullion-session-manager/issues/1829)) ([d7dd04c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7dd04c417d796a2fcea974e852e7ece57d25c13))
* **review-relay:** only the reviewer's own review counts as landed ([#1848](https://github.com/s3ntin3l8/mullion-session-manager/issues/1848)) ([6cbd53d](https://github.com/s3ntin3l8/mullion-session-manager/commit/6cbd53d586235328e0b8d516b8171a0076625d90)), closes [#1756](https://github.com/s3ntin3l8/mullion-session-manager/issues/1756)
* **shell-spawn:** end a child that errors before the deadline ([#1845](https://github.com/s3ntin3l8/mullion-session-manager/issues/1845)) ([#1849](https://github.com/s3ntin3l8/mullion-session-manager/issues/1849)) ([9083955](https://github.com/s3ntin3l8/mullion-session-manager/commit/9083955d1edd13007df45966a2b6b593ae27aa64))


### Performance Improvements

* **review-relay:** annotate relay state in the PR poller, not the batch route ([#1859](https://github.com/s3ntin3l8/mullion-session-manager/issues/1859)) ([9b9801e](https://github.com/s3ntin3l8/mullion-session-manager/commit/9b9801eacfe7b79d9399556f0f97c4bb8cbd1a9f)), closes [#1744](https://github.com/s3ntin3l8/mullion-session-manager/issues/1744)

## [0.3.44](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.43...v0.3.44) (2026-10-24)


### Features

* **agents:** support mcode (MiniMax Code) as a hosted agent CLI ([#1793](https://github.com/s3ntin3l8/mullion-session-manager/issues/1793)) ([570ee64](https://github.com/s3ntin3l8/mullion-session-manager/commit/570ee64d71b271813c67af794c0b6d5c13ca127b))
* **deploy:** launchd deployment for both roles + a launchctl self-update path ([#1718](https://github.com/s3ntin3l8/mullion-session-manager/issues/1718)) ([#1785](https://github.com/s3ntin3l8/mullion-session-manager/issues/1785)) ([aa012fc](https://github.com/s3ntin3l8/mullion-session-manager/commit/aa012fc0ed3df79c2cee3737e438a652bc58e270))


### Bug Fixes

* **deploy:** make node-pty's prebuilt spawn-helper executable on macOS ([#1805](https://github.com/s3ntin3l8/mullion-session-manager/issues/1805)) ([d7f0fbb](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7f0fbbcfbcc487904a880a66bf5bf82e642d60c))
* **deploy:** scope the other-role job teardown to the install root ([#1806](https://github.com/s3ntin3l8/mullion-session-manager/issues/1806)) ([b1ff641](https://github.com/s3ntin3l8/mullion-session-manager/commit/b1ff641b6e82c240bda91f4d9590193083790e62))
* log who deletes a session and how its attach client exits ([#1789](https://github.com/s3ntin3l8/mullion-session-manager/issues/1789)) ([466e2ef](https://github.com/s3ntin3l8/mullion-session-manager/commit/466e2ef8df3502693d6f898dc53452cc64f672ab))
* **pty:** the sessions-dir fallback root is a stable per-user directory ([#1762](https://github.com/s3ntin3l8/mullion-session-manager/issues/1762)) ([#1777](https://github.com/s3ntin3l8/mullion-session-manager/issues/1777)) ([3e893e8](https://github.com/s3ntin3l8/mullion-session-manager/commit/3e893e8c2bdc71dfb45bac56ae2bb5d2c556adcb))
* **review-relay:** stop the OAuth fallback for the Hermes marker and surface a failed write ([#1795](https://github.com/s3ntin3l8/mullion-session-manager/issues/1795)) ([caf487f](https://github.com/s3ntin3l8/mullion-session-manager/commit/caf487f436bb8ab287282ac9107aaa8bfc3b4f7d)), closes [#1790](https://github.com/s3ntin3l8/mullion-session-manager/issues/1790)
* **scope:** own every sessions dir this instance has used ([#1770](https://github.com/s3ntin3l8/mullion-session-manager/issues/1770)) ([#1772](https://github.com/s3ntin3l8/mullion-session-manager/issues/1772)) ([4a49c88](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a49c88a9ad6ce09f76c48cdf40979ff6d904bcc))
* **scripts:** make the macOS launchd check actually check, and stop mutating the host ([#1807](https://github.com/s3ntin3l8/mullion-session-manager/issues/1807)) ([ef61deb](https://github.com/s3ntin3l8/mullion-session-manager/commit/ef61debe593453ac0df6063143dafa5f82f1fd7b))
* **sessions:** a sessions dir this install moved away from stays owned ([#1771](https://github.com/s3ntin3l8/mullion-session-manager/issues/1771)) ([#1809](https://github.com/s3ntin3l8/mullion-session-manager/issues/1809)) ([c18c72d](https://github.com/s3ntin3l8/mullion-session-manager/commit/c18c72d932d54619f23a3f3318e401dc581b4ac1))
* stop concurrent pre-push test gates from overloading the host ([#1799](https://github.com/s3ntin3l8/mullion-session-manager/issues/1799)) ([abc4b4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/abc4b4abe1a38e18c11e1c6170441dec625735c4))
* **task-master:** name opencode v2's per-call model in the delegation clause ([#1781](https://github.com/s3ntin3l8/mullion-session-manager/issues/1781)) ([35a9c42](https://github.com/s3ntin3l8/mullion-session-manager/commit/35a9c42ccf0f6d044d1689161cb357a10dfc3883))
* **terminal:** join hard-wrapped file paths into one link ([#1778](https://github.com/s3ntin3l8/mullion-session-manager/issues/1778)) ([189f227](https://github.com/s3ntin3l8/mullion-session-manager/commit/189f22785c3a45d04dd56dc8a8ef60f10589509b))
* **test:** three environmental failures that made a small delivery take four hours ([#1788](https://github.com/s3ntin3l8/mullion-session-manager/issues/1788)) ([5824662](https://github.com/s3ntin3l8/mullion-session-manager/commit/582466211cf963e81055d1d5f2e41f837eb9eaf1))

## [0.3.43](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.42...v0.3.43) (2026-10-23)


### Features

* add the macOS detached scope backend ([#1716](https://github.com/s3ntin3l8/mullion-session-manager/issues/1716)) ([#1732](https://github.com/s3ntin3l8/mullion-session-manager/issues/1732)) ([3ce7f6d](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ce7f6d4db953537ca574e8fd83181ffc839aa32))
* extract a platform-neutral ScopeBackend seam for session scopes ([#1729](https://github.com/s3ntin3l8/mullion-session-manager/issues/1729)) ([7c44ea4](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c44ea46a26d1cdfbffb0857243a87641038cd15))
* **files:** open allowlisted files outside the project read-only ([#1765](https://github.com/s3ntin3l8/mullion-session-manager/issues/1765)) ([bcb19d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/bcb19d7a6489bef222dc26d507594691c06994d0))
* improve git sidebar and panel diffs, styling, and worktree actions ([#1696](https://github.com/s3ntin3l8/mullion-session-manager/issues/1696)) ([fd3669f](https://github.com/s3ntin3l8/mullion-session-manager/commit/fd3669fed59529fdb06602b386167d3873a02256))
* **opencode:** classify provider failures as stop_failure so api_error and the rate-limit grace apply ([fccf88a](https://github.com/s3ntin3l8/mullion-session-manager/commit/fccf88ae0a50ac2276dcc181782ceed40e5e0191)), closes [#1700](https://github.com/s3ntin3l8/mullion-session-manager/issues/1700) [#1702](https://github.com/s3ntin3l8/mullion-session-manager/issues/1702)
* **review-relay:** one review in flight per pull request ([#1752](https://github.com/s3ntin3l8/mullion-session-manager/issues/1752)) ([9d56c62](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d56c627b528f9a5ea5fa71903cb240065f6a474))
* **review:** add a Hermes issue-triage relay ([#1710](https://github.com/s3ntin3l8/mullion-session-manager/issues/1710)) ([217514e](https://github.com/s3ntin3l8/mullion-session-manager/commit/217514eb6fce5b46d5d4e7a79e9309d1f547a2ec))
* **review:** support remote-host projects and harden the review relay ([#1708](https://github.com/s3ntin3l8/mullion-session-manager/issues/1708)) ([40df22d](https://github.com/s3ntin3l8/mullion-session-manager/commit/40df22df28129b89fe24bd6d4e06b8be75ea7698))
* set emulator launch flags and AVD hardware sizes ([#1707](https://github.com/s3ntin3l8/mullion-session-manager/issues/1707)) ([34a6ec2](https://github.com/s3ntin3l8/mullion-session-manager/commit/34a6ec2c963c21eb1372d664fc3eb0fbd41344d8))
* **settings:** warn when the reviewer model collapses onto the implementer's ([#1738](https://github.com/s3ntin3l8/mullion-session-manager/issues/1738)) ([b946272](https://github.com/s3ntin3l8/mullion-session-manager/commit/b946272d875520c86c371286b706d052670ddbae))
* **tablet:** notice when an explicit split exceeds the pane cap ([#1699](https://github.com/s3ntin3l8/mullion-session-manager/issues/1699)) ([685eff7](https://github.com/s3ntin3l8/mullion-session-manager/commit/685eff75e391ce9b56bda1bf6f29df55f11f88ec))
* **task-master:** let workers delegate mechanical parts to a cheaper model ([#1737](https://github.com/s3ntin3l8/mullion-session-manager/issues/1737)) ([9f344c4](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f344c484acec4d029e442235c3ff210ae5e93f0))
* **task-master:** make `Manual: true` the exception, not the default ([#1739](https://github.com/s3ntin3l8/mullion-session-manager/issues/1739)) ([f4abf8a](https://github.com/s3ntin3l8/mullion-session-manager/commit/f4abf8a9aa5bed40cc33207290411937571315e5))
* **ui:** show the review relay's state for a pull request ([#1712](https://github.com/s3ntin3l8/mullion-session-manager/issues/1712)) ([bb65fcd](https://github.com/s3ntin3l8/mullion-session-manager/commit/bb65fcdc869b199b7e8c3de0038ea9cee6f69e7c))


### Bug Fixes

* **conventions:** one relay path for reviews, workflow rules only in conventions ([#1759](https://github.com/s3ntin3l8/mullion-session-manager/issues/1759)) ([8f2c6c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/8f2c6c3791b76006ecbbfe719a8a79f367081a56))
* **demo:** check the terminal's cell geometry before each terminal shot ([#1693](https://github.com/s3ntin3l8/mullion-session-manager/issues/1693)) ([d765ca0](https://github.com/s3ntin3l8/mullion-session-manager/commit/d765ca06952b4a25c77f069ec2ff747377627011))
* **demo:** keep screenshot agents from going quiet and print into a live terminal ([#1688](https://github.com/s3ntin3l8/mullion-session-manager/issues/1688)) ([6fbc2fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/6fbc2fdc5bd6e9598239537fa07469ee92e1618f))
* **demo:** require one laid-out terminal and gate the mobile shot on it ([#1690](https://github.com/s3ntin3l8/mullion-session-manager/issues/1690)) ([d293571](https://github.com/s3ntin3l8/mullion-session-manager/commit/d2935716b4d7eb66e09bb4c5a06606c27e22610c))
* **demo:** tear the screenshot demo down on a failed launch or Ctrl-C ([#1691](https://github.com/s3ntin3l8/mullion-session-manager/issues/1691)) ([e23dd77](https://github.com/s3ntin3l8/mullion-session-manager/commit/e23dd7725deebdee537fd4038c09c1646a859b7b))
* **layout:** follow layoutMode in tier CSS ([#1695](https://github.com/s3ntin3l8/mullion-session-manager/issues/1695)) ([38bc72c](https://github.com/s3ntin3l8/mullion-session-manager/commit/38bc72c25d0a844bb528064cb2ebedf6b8aeb912))
* make the sun_path limit platform-aware, and the fallback tmpdir-derived ([#1748](https://github.com/s3ntin3l8/mullion-session-manager/issues/1748)) ([65b0d56](https://github.com/s3ntin3l8/mullion-session-manager/commit/65b0d568e4546ad9a6576be22522e934a4c2e8cd))
* **review-relay:** let a session ask about a PR in another registered repo ([#1760](https://github.com/s3ntin3l8/mullion-session-manager/issues/1760)) ([83efba9](https://github.com/s3ntin3l8/mullion-session-manager/commit/83efba9f0a2d2e21b7a6151f7463da8d8ef92012))
* **review:** answer 503 for an unreachable project host, and test the CLI's cut ([#1713](https://github.com/s3ntin3l8/mullion-session-manager/issues/1713)) ([98c3f05](https://github.com/s3ntin3l8/mullion-session-manager/commit/98c3f051caeb4eaa3601f4cea1cf39555c34226f))
* **test:** keep the suite tmp dir short enough for unix socket paths ([#1740](https://github.com/s3ntin3l8/mullion-session-manager/issues/1740)) ([ab1bb46](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab1bb46b073f265c239fcd863b8459447a4e7dfd))
* **test:** scrub the pre-push hook's git env so tests can't rewrite the real checkout ([#1692](https://github.com/s3ntin3l8/mullion-session-manager/issues/1692)) ([e6518d2](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6518d284c3bf6ebdc882ef45fee96f3fe9391d8))
* **test:** stop the scrollback eviction test timing out under host load ([#1736](https://github.com/s3ntin3l8/mullion-session-manager/issues/1736)) ([f9689c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9689c17d02e630baa3d3125fa9557a01258cec0))
* **ui:** size menus against the visible viewport ([#1697](https://github.com/s3ntin3l8/mullion-session-manager/issues/1697)) ([e1cfadb](https://github.com/s3ntin3l8/mullion-session-manager/commit/e1cfadb1498ecd6de2f4597cf6d9ee152b23eea1))
* **workspaces:** show a banner when the initial load gives up ([#1698](https://github.com/s3ntin3l8/mullion-session-manager/issues/1698)) ([df2c0dd](https://github.com/s3ntin3l8/mullion-session-manager/commit/df2c0dda47e7df48b9c4f06ea690a1f997cd8b35))

## [0.3.42](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.41...v0.3.42) (2026-10-18)


### Features

* adaptive multi-session CPU resource governance ([#1680](https://github.com/s3ntin3l8/mullion-session-manager/issues/1680)) ([e52c45a](https://github.com/s3ntin3l8/mullion-session-manager/commit/e52c45aa0be711ecc31ef9c6a2c6b274fd2f509d))
* broaden Claude scratch cleanup beyond registered session dirs ([#1665](https://github.com/s3ntin3l8/mullion-session-manager/issues/1665)) ([2c3fea6](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c3fea68a2c09a9ff3e39f8d2e50ef4a0d6f5870))
* compact opencode.db in aggressive disk cleanup ([#1666](https://github.com/s3ntin3l8/mullion-session-manager/issues/1666)) ([8f2332d](https://github.com/s3ntin3l8/mullion-session-manager/commit/8f2332d754d293937cc85937c2bcf5657c08a4a3))
* dedicated Storage settings tab with non-blocking disk measurement ([#1674](https://github.com/s3ntin3l8/mullion-session-manager/issues/1674)) ([1c6e911](https://github.com/s3ntin3l8/mullion-session-manager/commit/1c6e911f30d5ca25b9d1df39c3ff943a0551be4e))
* dispatch Hermes reviews via the Runs API, with review status and stop ([#1675](https://github.com/s3ntin3l8/mullion-session-manager/issues/1675)) ([a324b4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/a324b4b2bb02124f6016e2034a8a0b4c7ce84077))
* drag & drop any file type and multiple files into the terminal ([#1622](https://github.com/s3ntin3l8/mullion-session-manager/issues/1622)) ([625d41e](https://github.com/s3ntin3l8/mullion-session-manager/commit/625d41ee7a608ba87b85eb85d3b815db46ddef02))
* events.subscribe can include the caller's children ([#1626](https://github.com/s3ntin3l8/mullion-session-manager/issues/1626)) ([#1646](https://github.com/s3ntin3l8/mullion-session-manager/issues/1646)) ([df88a87](https://github.com/s3ntin3l8/mullion-session-manager/commit/df88a87801590e7367b0c0c55c641b7ab1ca084a))
* git view with branches, worktrees and commit graph ([#1684](https://github.com/s3ntin3l8/mullion-session-manager/issues/1684)) ([5732121](https://github.com/s3ntin3l8/mullion-session-manager/commit/57321214cac7aa8c05576eecc886c6364d61b656))
* harden file-drop uploads (retention, rate limit, agent gate, path quoting) ([#1643](https://github.com/s3ntin3l8/mullion-session-manager/issues/1643)) ([4f6f5a9](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f6f5a983999b4385b1535018e5744aaff71595a))
* isolate session TMPDIR and automate temporary file cleanup ([#1679](https://github.com/s3ntin3l8/mullion-session-manager/issues/1679)) ([b9371ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/b9371aeec9827113bcd89d3e7d5b9d232eae9c9a))
* issues view with filters, detail and start-work ([#1683](https://github.com/s3ntin3l8/mullion-session-manager/issues/1683)) ([fda8e93](https://github.com/s3ntin3l8/mullion-session-manager/commit/fda8e932a1ca5d989dd8d20bb987060363fd7078))
* mullion status / report_status — self-reported state for CLIs without a hook adapter ([#1647](https://github.com/s3ntin3l8/mullion-session-manager/issues/1647)) ([3563405](https://github.com/s3ntin3l8/mullion-session-manager/commit/3563405f43b81bce4c9cc5fc4d35c2a157fe7d9e))
* PR drill-in with conversation, reviews and actions ([#1685](https://github.com/s3ntin3l8/mullion-session-manager/issues/1685)) ([bba00b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/bba00b958f45d61e6dd6f1d1c721173c3d259563))
* PR review state in the poller, with push on change ([#1676](https://github.com/s3ntin3l8/mullion-session-manager/issues/1676)) ([cf9ddc1](https://github.com/s3ntin3l8/mullion-session-manager/commit/cf9ddc15cea83d126845c42ab995c417f961e755))
* PR/review state in session status and notifications ([#1686](https://github.com/s3ntin3l8/mullion-session-manager/issues/1686)) ([ade9f3b](https://github.com/s3ntin3l8/mullion-session-manager/commit/ade9f3b05f6970d107151239ab063ae03ec2bbe4))
* remove stale developer worktrees in aggressive disk cleanup ([#1671](https://github.com/s3ntin3l8/mullion-session-manager/issues/1671)) ([060c467](https://github.com/s3ntin3l8/mullion-session-manager/commit/060c467fc5a29e1caaf1f3bae77e45429762238c))
* review provider setting and built-in Hermes prompt for request_review ([#1670](https://github.com/s3ntin3l8/mullion-session-manager/issues/1670)) ([b7c8bc6](https://github.com/s3ntin3l8/mullion-session-manager/commit/b7c8bc63834e8e89e4485e3b82faef9453bd1bca))
* run disk cleanup as a background job with polled status ([#1678](https://github.com/s3ntin3l8/mullion-session-manager/issues/1678)) ([e44ef8e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e44ef8e767b1be128f9fdd5841addd080f57dffc))
* sessions.prompt — type a prompt into a running child agent ([#1635](https://github.com/s3ntin3l8/mullion-session-manager/issues/1635)) ([cfa28f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/cfa28f0f869ae6f5f16c68e894960182d82f9712))
* sessions.wait_for_output — wait for a child to print a string ([#1654](https://github.com/s3ntin3l8/mullion-session-manager/issues/1654)) ([379e809](https://github.com/s3ntin3l8/mullion-session-manager/commit/379e80977cd93ac07e8db78cb849486e072b06d6))
* spawn_child can open the child's panel beside its parent ([#1655](https://github.com/s3ntin3l8/mullion-session-manager/issues/1655)) ([8591744](https://github.com/s3ntin3l8/mullion-session-manager/commit/8591744ba166bc22b2001f787348b79f152eb1da))


### Bug Fixes

* attach one close/error listener per socket in ws broadcast channels ([#1658](https://github.com/s3ntin3l8/mullion-session-manager/issues/1658)) ([d27cf11](https://github.com/s3ntin3l8/mullion-session-manager/commit/d27cf11e9f549d06399e0d653cfb671b0895fc30)), closes [#1640](https://github.com/s3ntin3l8/mullion-session-manager/issues/1640)
* **demo:** tear down cleanly when a child fails to spawn ([#1648](https://github.com/s3ntin3l8/mullion-session-manager/issues/1648)) ([281d3b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/281d3b5accf20765e0d66389ce774acab9262c6e))
* events.subscribe includeChildren — keep seen pinned, bound lookups, fix docs ([#1661](https://github.com/s3ntin3l8/mullion-session-manager/issues/1661)) ([4ddb8b4](https://github.com/s3ntin3l8/mullion-session-manager/commit/4ddb8b425afa09bf2bbe02728e91935f7ea40e96))
* **frontend:** theme the git history and issue-sort selects, fit all kanban columns at 1600px ([#1687](https://github.com/s3ntin3l8/mullion-session-manager/issues/1687)) ([25c3e94](https://github.com/s3ntin3l8/mullion-session-manager/commit/25c3e9431cd87099fe81ad9ee014462fa1facaea))
* keep SSH-agent bridge sessions alive across laptop sleep ([#1644](https://github.com/s3ntin3l8/mullion-session-manager/issues/1644)) ([0b6ebae](https://github.com/s3ntin3l8/mullion-session-manager/commit/0b6ebae22db564237f700ff51d97e0752ed7434a))
* keep the previous bridge session id valid until the rotated one is used ([#1660](https://github.com/s3ntin3l8/mullion-session-manager/issues/1660)) ([050dcc1](https://github.com/s3ntin3l8/mullion-session-manager/commit/050dcc1db445a48d5e9aa121e5d3bc4aeff992a9))
* list issues with an issues-capable token ([#1673](https://github.com/s3ntin3l8/mullion-session-manager/issues/1673)) ([5e7f853](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e7f8531efbcb9145b02b6ab59541a27c22ab540))
* log rejected /ws/agent-bridge upgrades and document proxy troubleshooting ([#1659](https://github.com/s3ntin3l8/mullion-session-manager/issues/1659)) ([816c4c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/816c4c27e27b17bab2cf91692df184b62b4a10eb))
* reject parent→child control for remote-host sessions cleanly ([#1657](https://github.com/s3ntin3l8/mullion-session-manager/issues/1657)) ([b2d1aab](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2d1aab00b958c56c7269d53bd86d52c638ec61c))
* strip GIT_CONFIG from git subprocesses and trip on checkout config changes ([#1663](https://github.com/s3ntin3l8/mullion-session-manager/issues/1663)) ([78faf95](https://github.com/s3ntin3l8/mullion-session-manager/commit/78faf95836b7e4d50752aaa214db636857fa7d47)), closes [#1649](https://github.com/s3ntin3l8/mullion-session-manager/issues/1649)
* **workspaces:** guarantee a default workspace on a fresh database ([#1636](https://github.com/s3ntin3l8/mullion-session-manager/issues/1636)) ([1825337](https://github.com/s3ntin3l8/mullion-session-manager/commit/182533727113b982063eb84daa3a74fb4518f149))

## [0.3.41](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.40...v0.3.41) (2026-10-16)


### Features

* isolated demo instance and screenshot pipeline ([#1619](https://github.com/s3ntin3l8/mullion-session-manager/issues/1619)) ([56aec6d](https://github.com/s3ntin3l8/mullion-session-manager/commit/56aec6dcbd4ef83543f84e7eb9f43e13c685dae8))
* parent sessions can inspect and kill their own children ([#1632](https://github.com/s3ntin3l8/mullion-session-manager/issues/1632)) ([504fd77](https://github.com/s3ntin3l8/mullion-session-manager/commit/504fd77cb349cea4374b9da9cf2c6a1351af212a))
* relay Hermes review requests from Mullion sessions ([#1631](https://github.com/s3ntin3l8/mullion-session-manager/issues/1631)) ([1fe515c](https://github.com/s3ntin3l8/mullion-session-manager/commit/1fe515c1d80994c5aff6ad47247492d919a5c21a))
* server-owned sessions.wait for child session status ([#1633](https://github.com/s3ntin3l8/mullion-session-manager/issues/1633)) ([7b7fd70](https://github.com/s3ntin3l8/mullion-session-manager/commit/7b7fd70375dedadbb98d7f4d67abe61c1e0e0b58))


### Bug Fixes

* **right-sidebar:** center icon buttons, inline project picker, flat CI checklist ([#1620](https://github.com/s3ntin3l8/mullion-session-manager/issues/1620)) ([3b6f539](https://github.com/s3ntin3l8/mullion-session-manager/commit/3b6f539ba5e914cce876861c63e6cc55a16ab3c0))

## [0.3.40](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.39...v0.3.40) (2026-10-15)


### Features

* clean up Claude session scratch per session in temp cleanup ([#1615](https://github.com/s3ntin3l8/mullion-session-manager/issues/1615)) ([b0e404f](https://github.com/s3ntin3l8/mullion-session-manager/commit/b0e404f8cd1c7f2f4b90a5c40e5ade4cd9f7aea8))
* free Docker build cache after 24h in safe cleanup ([#1613](https://github.com/s3ntin3l8/mullion-session-manager/issues/1613)) ([5ae0238](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ae0238ee88d2ca86cb181ac9f3b4706b43fe20d))
* **git:** report git status failure reasons for remote-host projects ([#1617](https://github.com/s3ntin3l8/mullion-session-manager/issues/1617)) ([1547c10](https://github.com/s3ntin3l8/mullion-session-manager/commit/1547c10ec7d9e40b3d5c233cf1a9153dba98c807))
* opt-in ~/.cache cleanup in aggressive disk cleanup ([#1616](https://github.com/s3ntin3l8/mullion-session-manager/issues/1616)) ([2325090](https://github.com/s3ntin3l8/mullion-session-manager/commit/23250905fcc9574423e844031cfdbe3fde2d9ae0))
* stable confirm buttons and host temp-file tier for disk cleanup ([#1610](https://github.com/s3ntin3l8/mullion-session-manager/issues/1610)) ([c80d36b](https://github.com/s3ntin3l8/mullion-session-manager/commit/c80d36b7e30c30f9e9a9bc2f29d270dbc4a7aa7e))


### Bug Fixes

* **git-status:** report why git status failed and guard tests against GIT_DIR leaks ([#1611](https://github.com/s3ntin3l8/mullion-session-manager/issues/1611)) ([e1b3f22](https://github.com/s3ntin3l8/mullion-session-manager/commit/e1b3f223116894d95e28d40e22c6d0e2af2c7721))
* **right-sidebar:** polish icons, embed GitHub panel, editor-only file opens, Project view ([#1603](https://github.com/s3ntin3l8/mullion-session-manager/issues/1603)) ([48236f7](https://github.com/s3ntin3l8/mullion-session-manager/commit/48236f7c8feea52ef61f97833aecb1addde29ca2))

## [0.3.39](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.38...v0.3.39) (2026-10-15)


### Features

* consolidate setup panels into a tabbed Project panel ([#1581](https://github.com/s3ntin3l8/mullion-session-manager/issues/1581)) ([cc5e008](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc5e008c05ec4c8547cdc0c96bafa24cb0da1f49))
* GitHub summary view in the right sidebar ([#1582](https://github.com/s3ntin3l8/mullion-session-manager/issues/1582)) ([e488522](https://github.com/s3ntin3l8/mullion-session-manager/commit/e488522816d3c31347a3d97597e53c552ceeef03))
* **mobile:** attach-image key in key bar, icon Paste/Copy, desktop drop-to-attach ([#1589](https://github.com/s3ntin3l8/mullion-session-manager/issues/1589)) ([706e157](https://github.com/s3ntin3l8/mullion-session-manager/commit/706e1571f9b0fe5411e126c8b4fbea76cebe33d2))
* **opencode:** derive session_diff and emit failure notifications under v2 ([#1599](https://github.com/s3ntin3l8/mullion-session-manager/issues/1599)) ([b3ae1d8](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3ae1d876d61224294b77a5d98f19d0c94f37abe))
* **opencode:** detect the installed opencode version and warn when it is older than 2.0.29 ([#1600](https://github.com/s3ntin3l8/mullion-session-manager/issues/1600)) ([3e80644](https://github.com/s3ntin3l8/mullion-session-manager/commit/3e80644c5f16332cbfb81320f06fa788d8b53b0b))
* **opencode:** remote approval of permission prompts via a parallel review gate ([#1598](https://github.com/s3ntin3l8/mullion-session-manager/issues/1598)) ([59da360](https://github.com/s3ntin3l8/mullion-session-manager/commit/59da36094ca1edec650e2e56033d0718b4b64962))
* **opencode:** support opencode v2 (min 2.0.29) ([#1596](https://github.com/s3ntin3l8/mullion-session-manager/issues/1596)) ([a4c3efc](https://github.com/s3ntin3l8/mullion-session-manager/commit/a4c3efc742570e79340f7c654ade779df95d9568))
* **palette:** Toggle right sidebar command ([#1583](https://github.com/s3ntin3l8/mullion-session-manager/issues/1583)) ([9d6f061](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d6f06191a872afb74fa1e98ccc949928045c4ec))
* pinnable right sidebar with Git view ([#1580](https://github.com/s3ntin3l8/mullion-session-manager/issues/1580)) ([df69f46](https://github.com/s3ntin3l8/mullion-session-manager/commit/df69f469f80386714ddbaf2e4d3cde76b8756b66))
* **right-sidebar:** default-branch CI badge on the GitHub rail icon ([#1588](https://github.com/s3ntin3l8/mullion-session-manager/issues/1588)) ([2052919](https://github.com/s3ntin3l8/mullion-session-manager/commit/2052919db73702682a3d1a61a273192bd6d0380b))
* **right-sidebar:** Files view (project file tree) ([#1584](https://github.com/s3ntin3l8/mullion-session-manager/issues/1584)) ([a1f0c2d](https://github.com/s3ntin3l8/mullion-session-manager/commit/a1f0c2d6161781f2941fe57ce3f7c2613886c9b7))
* **right-sidebar:** tablet right-edge swipe and Ctrl/Cmd+Alt+B toggle ([#1586](https://github.com/s3ntin3l8/mullion-session-manager/issues/1586)) ([0f083b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/0f083b6e16f6384d8fa83b1c09ca069cfbee2394)), closes [#1579](https://github.com/s3ntin3l8/mullion-session-manager/issues/1579)


### Bug Fixes

* accurate Docker cleanup preview and aggressive cleanup tier ([#1587](https://github.com/s3ntin3l8/mullion-session-manager/issues/1587)) ([e2b876a](https://github.com/s3ntin3l8/mullion-session-manager/commit/e2b876abab67f0c850e70f421968ff0e368e6c1e))
* faster launcher load and clearer project picker in mobile palette ([#1590](https://github.com/s3ntin3l8/mullion-session-manager/issues/1590)) ([13dfeed](https://github.com/s3ntin3l8/mullion-session-manager/commit/13dfeed349ada870988c2601d16dff6bc2108dca))
* **opencode:** deny Task Master skills at agent level so a user's agent-level allow can't win ([#1597](https://github.com/s3ntin3l8/mullion-session-manager/issues/1597)) ([ffc1145](https://github.com/s3ntin3l8/mullion-session-manager/commit/ffc11454c719a4d334df14bb4abe9f92bdc4a32b)), closes [#1595](https://github.com/s3ntin3l8/mullion-session-manager/issues/1595)
* **opencode:** treat --standalone=&lt;value&gt; as already present in the launch transform ([#1601](https://github.com/s3ntin3l8/mullion-session-manager/issues/1601)) ([6729347](https://github.com/s3ntin3l8/mullion-session-manager/commit/6729347231e261c528d5b77c467f60665abbe403))
* **sessions:** let ending an exited session dismiss it ([#1575](https://github.com/s3ntin3l8/mullion-session-manager/issues/1575)) ([d54526b](https://github.com/s3ntin3l8/mullion-session-manager/commit/d54526bdb074dbb5fea41fd02d399ba35378dbad))

## [0.3.38](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.37...v0.3.38) (2026-10-12)


### Features

* file editor follow-ups — worktree roots, rename/delete, search, open from git/terminal ([#1574](https://github.com/s3ntin3l8/mullion-session-manager/issues/1574)) ([d7371e9](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7371e9dffbbd1507db616e95388ec4713db1340))
* project file editor panel ([#1572](https://github.com/s3ntin3l8/mullion-session-manager/issues/1572)) ([833e217](https://github.com/s3ntin3l8/mullion-session-manager/commit/833e217a4fd5ac89e3f5026b045fb874632c76e3))

## [0.3.37](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.36...v0.3.37) (2026-10-12)


### Bug Fixes

* allow quick sidebar session kill confirmation ([#1557](https://github.com/s3ntin3l8/mullion-session-manager/issues/1557)) ([16aab1c](https://github.com/s3ntin3l8/mullion-session-manager/commit/16aab1cdb30ec3b9fb179d887d73c674323cba32))
* scrub host DISPLAY/WAYLAND_DISPLAY from session env so Codex copy reaches the browser ([#1561](https://github.com/s3ntin3l8/mullion-session-manager/issues/1561)) ([524edf0](https://github.com/s3ntin3l8/mullion-session-manager/commit/524edf0198b0eed32e811c6d22215f16d3b97ca1))

## [0.3.36](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.35...v0.3.36) (2026-10-06)


### Features

* **browser:** map macOS Cmd chords to Ctrl in the streamed browser pane ([#1511](https://github.com/s3ntin3l8/mullion-session-manager/issues/1511)) ([84107f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/84107f0f9993da5ab5b7ddd90cb94f53da81fdbd)), closes [#1503](https://github.com/s3ntin3l8/mullion-session-manager/issues/1503)
* **mobile:** open Tasks inside the phone navigator ([#1512](https://github.com/s3ntin3l8/mullion-session-manager/issues/1512)) ([e7ccd3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e7ccd3ec19389983b6655d5cfd6fe25b80c967a6))
* small model setting for Claude Code ([#1515](https://github.com/s3ntin3l8/mullion-session-manager/issues/1515)) ([17cd233](https://github.com/s3ntin3l8/mullion-session-manager/commit/17cd233480e42254faed946b41b76c0333a20dbb))
* **tablet:** Android back closes tablet overlays ([#1537](https://github.com/s3ntin3l8/mullion-session-manager/issues/1537)) ([0e1318b](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e1318b4393f66d0db4253b03b6c8f6c7c7028ff))
* **tablet:** notifications bottom sheet on touch tablets ([#1547](https://github.com/s3ntin3l8/mullion-session-manager/issues/1547)) ([26ab624](https://github.com/s3ntin3l8/mullion-session-manager/commit/26ab6245224f4aaad0f01ded1fe3e70aaf1f897d))
* **tablet:** tabbed navigator slide-over and two-column Tasks board ([#1552](https://github.com/s3ntin3l8/mullion-session-manager/issues/1552)) ([e4190c6](https://github.com/s3ntin3l8/mullion-session-manager/commit/e4190c6e3c8c7e06a4b44ed4b9e15edeed6f5580))
* **tablet:** toolbar session picker and slimmer tablet toolbar ([#1550](https://github.com/s3ntin3l8/mullion-session-manager/issues/1550)) ([f7862d3](https://github.com/s3ntin3l8/mullion-session-manager/commit/f7862d3bce5d2dc47afb77f4499ec30c61785a09))
* **tablet:** touch pane management and fold/unfold save continuity ([#1556](https://github.com/s3ntin3l8/mullion-session-manager/issues/1556)) ([e7f6412](https://github.com/s3ntin3l8/mullion-session-manager/commit/e7f6412ebac84c9690b6cc67a5c7f2e5ca63260e))
* **terminal:** in-place resync for remote-host terminal attaches ([#1549](https://github.com/s3ntin3l8/mullion-session-manager/issues/1549)) ([320d8af](https://github.com/s3ntin3l8/mullion-session-manager/commit/320d8af56cfbf068f79def6486ddb37672ece8c6))


### Bug Fixes

* **browser:** keep Ctrl/Cmd held across synthetic copy/cut press ([#1505](https://github.com/s3ntin3l8/mullion-session-manager/issues/1505)) ([7b2f63e](https://github.com/s3ntin3l8/mullion-session-manager/commit/7b2f63e9b276c6933e3f270f4d0e79bbbae0b168)), closes [#1491](https://github.com/s3ntin3l8/mullion-session-manager/issues/1491)
* **control-socket:** bound per-connection load and harden handshake ([#1538](https://github.com/s3ntin3l8/mullion-session-manager/issues/1538)) ([46dcb8c](https://github.com/s3ntin3l8/mullion-session-manager/commit/46dcb8cbcd77c6286e299a0205eaace336dabcc7))
* **control-socket:** reject Object.prototype op names instead of crashing ([#1516](https://github.com/s3ntin3l8/mullion-session-manager/issues/1516)) ([7ca7090](https://github.com/s3ntin3l8/mullion-session-manager/commit/7ca7090086aab2a2dd2960d2f316aa1a0e03c75f))
* **control-socket:** spawn_child allowlist and session-scope re-check ([#1542](https://github.com/s3ntin3l8/mullion-session-manager/issues/1542)) ([9fd99a4](https://github.com/s3ntin3l8/mullion-session-manager/commit/9fd99a43c7df1087ede702e6b0f6bc913a670437))
* **pty-manager:** idempotent exit event and validate session id before touching files ([#1535](https://github.com/s3ntin3l8/mullion-session-manager/issues/1535)) ([5fdc460](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fdc460e0bfbdd646a1c9fc63671908e5bb78e2f))
* **pty-manager:** retire in-flight spawns and restore latch timestamps ([#1528](https://github.com/s3ntin3l8/mullion-session-manager/issues/1528)) ([4d283b2](https://github.com/s3ntin3l8/mullion-session-manager/commit/4d283b2dc63531a519923e427d4e0f5c17d89e59))
* retry slow socket probes before treating them as a live listener ([#1510](https://github.com/s3ntin3l8/mullion-session-manager/issues/1510)) ([2b9f715](https://github.com/s3ntin3l8/mullion-session-manager/commit/2b9f7159a162e1f108d79836a86c3834d029f12f)), closes [#1502](https://github.com/s3ntin3l8/mullion-session-manager/issues/1502)
* **security:** enforce WS/CSRF origin checks without in-app auth and harden /tmp fallback ([#1527](https://github.com/s3ntin3l8/mullion-session-manager/issues/1527)) ([471382c](https://github.com/s3ntin3l8/mullion-session-manager/commit/471382c573603505c1a971593ae7e44cbc7bb25f))
* **session-env:** derive stripped server env keys from the env schema ([#1526](https://github.com/s3ntin3l8/mullion-session-manager/issues/1526)) ([a4b0a11](https://github.com/s3ntin3l8/mullion-session-manager/commit/a4b0a115d52e18fca056e228ebb880ca02b5209b))
* **sessions:** harden uploads, state-file writes, promote race and session list ([#1534](https://github.com/s3ntin3l8/mullion-session-manager/issues/1534)) ([f840cd3](https://github.com/s3ntin3l8/mullion-session-manager/commit/f840cd33072863b570b1f317d13a993623613b3e))
* **sessions:** terminate dead sessions in reconciler and close create-rollback leaks ([#1530](https://github.com/s3ntin3l8/mullion-session-manager/issues/1530)) ([129afe0](https://github.com/s3ntin3l8/mullion-session-manager/commit/129afe071c7f94bd3f9919925c9d1579141f81a1))
* settings nav/toggle polish, right-click paste parity, per-role CLI models ([#1514](https://github.com/s3ntin3l8/mullion-session-manager/issues/1514)) ([990ba17](https://github.com/s3ntin3l8/mullion-session-manager/commit/990ba174eaddd7c3fa96763418c91748bb74dd1d))
* **terminal:** resync after dropped PTY chunks, queue input while upstream connects ([#1536](https://github.com/s3ntin3l8/mullion-session-manager/issues/1536)) ([6882b7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/6882b7d87988a9c802a304c0c1bf138144dfe46f))


### Performance Improvements

* **pty-manager:** fast paths for PTY output, scrollback slabs, hook context ([#1540](https://github.com/s3ntin3l8/mullion-session-manager/issues/1540)) ([cee5465](https://github.com/s3ntin3l8/mullion-session-manager/commit/cee5465d41a36f854c45c18885b486a2c670d6b5))
* **session-process:** TTL cache for listOwnedScopes with spawn-time invalidation ([#1551](https://github.com/s3ntin3l8/mullion-session-manager/issues/1551)) ([5fda343](https://github.com/s3ntin3l8/mullion-session-manager/commit/5fda343b1398364720d952cda25b48f9b577afec)), closes [#1541](https://github.com/s3ntin3l8/mullion-session-manager/issues/1541)

## [0.3.35](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.34...v0.3.35) (2026-09-30)


### Features

* **browser:** clipboard sync for the streamed browser pane ([#1490](https://github.com/s3ntin3l8/mullion-session-manager/issues/1490)) ([3cf3188](https://github.com/s3ntin3l8/mullion-session-manager/commit/3cf318858d65609bbdb7c483e833e33cf51c3612))
* **devices:** add a clipboard get/set verb to device_action ([#1484](https://github.com/s3ntin3l8/mullion-session-manager/issues/1484)) ([260d27c](https://github.com/s3ntin3l8/mullion-session-manager/commit/260d27cc4544d2b219d73db7f24334694b27b47c))
* **devices:** plumb modifier chords (Ctrl+A etc.) through the AVD panel via metaState ([#1494](https://github.com/s3ntin3l8/mullion-session-manager/issues/1494)) ([3702597](https://github.com/s3ntin3l8/mullion-session-manager/commit/3702597bb008850c2a07b7670bece95768396bd9)), closes [#1422](https://github.com/s3ntin3l8/mullion-session-manager/issues/1422)
* **notifications:** support acknowledging attention for remote-hosted sessions ([#1483](https://github.com/s3ntin3l8/mullion-session-manager/issues/1483)) ([d8f534b](https://github.com/s3ntin3l8/mullion-session-manager/commit/d8f534bf33d73bf5bb408ced9f5ec78cea9b63a4)), closes [#1472](https://github.com/s3ntin3l8/mullion-session-manager/issues/1472)
* **notifications:** sync read-cursor and cross-client 'seen' broadcast to remote-hosted sessions ([#1493](https://github.com/s3ntin3l8/mullion-session-manager/issues/1493)) ([b7275d7](https://github.com/s3ntin3l8/mullion-session-manager/commit/b7275d7518df63a2274204d9bc30807198825627))


### Bug Fixes

* **deploy:** allow skipping systemd in install.sh and reload daemon on self-update ([#1487](https://github.com/s3ntin3l8/mullion-session-manager/issues/1487)) ([2013f1c](https://github.com/s3ntin3l8/mullion-session-manager/commit/2013f1c4d3cca84eebcf9a67665e99016c681381))
* **mobile:** scrollback viewer, mobile key-bar pressed state, palette close ([#1488](https://github.com/s3ntin3l8/mullion-session-manager/issues/1488)) ([40ec5f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/40ec5f47d1210f07236da3c9ea3e5c38c2795d3f))
* **tasks:** only ingest issues and comments from trusted authors ([#1496](https://github.com/s3ntin3l8/mullion-session-manager/issues/1496)) ([6e5ee79](https://github.com/s3ntin3l8/mullion-session-manager/commit/6e5ee797b43af9d7a7379f8253db6e7855ea7b47))

## [0.3.34](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.33...v0.3.34) (2026-09-28)


### Features

* **devices:** clipboard sync and copy-screenshot for the AVD panel ([#1436](https://github.com/s3ntin3l8/mullion-session-manager/issues/1436)) ([34a577c](https://github.com/s3ntin3l8/mullion-session-manager/commit/34a577cb103c4a1e0b885de90b477053ee64d398))
* **launcher:** per-session model picker in the command palette ([#1451](https://github.com/s3ntin3l8/mullion-session-manager/issues/1451)) ([3c2e75f](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c2e75fe7ee9f65f34ab8870fad15e9c4862d48a))
* **mobile:** full-screen phone navigator, toolbar cleanup, back button ([#1443](https://github.com/s3ntin3l8/mullion-session-manager/issues/1443)) ([e77137e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e77137e74b5d63a040d2b925ed1375f0d8ff4769))
* **mobile:** phone never saves workspace layouts ([#1453](https://github.com/s3ntin3l8/mullion-session-manager/issues/1453)) ([8c108e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/8c108e31c72875d076c2b5f56c605d334db8edae)), closes [#1426](https://github.com/s3ntin3l8/mullion-session-manager/issues/1426)
* **mobile:** phone notifications bottom sheet ([#1442](https://github.com/s3ntin3l8/mullion-session-manager/issues/1442)) ([8bd5a90](https://github.com/s3ntin3l8/mullion-session-manager/commit/8bd5a900d004c4756ccf2f2a94a872ef47a7fcde))
* **mobile:** settings polish on phone ([#1447](https://github.com/s3ntin3l8/mullion-session-manager/issues/1447)) ([ae74320](https://github.com/s3ntin3l8/mullion-session-manager/commit/ae74320d0d4f0f513724893b68ca19b984c90f85))
* **mobile:** task board one column at a time on phone ([#1446](https://github.com/s3ntin3l8/mullion-session-manager/issues/1446)) ([10af9e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/10af9e332f584c2c02fb3c8c4920cd90cd14ed34))
* **mobile:** universal phone session picker grouped by project ([#1441](https://github.com/s3ntin3l8/mullion-session-manager/issues/1441)) ([551a757](https://github.com/s3ntin3l8/mullion-session-manager/commit/551a757d003c35290f07bd215c0518baafbecf94))
* **notifications:** acknowledge clears non-blocking attention; app badge ([#1473](https://github.com/s3ntin3l8/mullion-session-manager/issues/1473)) ([76f4032](https://github.com/s3ntin3l8/mullion-session-manager/commit/76f40324fb798bd84e451b563ff4906e5e61fa94)), closes [#1430](https://github.com/s3ntin3l8/mullion-session-manager/issues/1430) [#1433](https://github.com/s3ntin3l8/mullion-session-manager/issues/1433)
* **notifications:** one click destination, safe browser notifications ([#1456](https://github.com/s3ntin3l8/mullion-session-manager/issues/1456)) ([69c9c9c](https://github.com/s3ntin3l8/mullion-session-manager/commit/69c9c9c089db450a596cbf777b9a362276e26be9))
* **notifications:** read state survives reload and syncs across devices ([#1460](https://github.com/s3ntin3l8/mullion-session-manager/issues/1460)) ([b6a1332](https://github.com/s3ntin3l8/mullion-session-manager/commit/b6a1332f3ab27e7e3a486456ceb09caaf8fc02e1))
* **settings:** per-CLI default model pickers in a new Models section ([#1437](https://github.com/s3ntin3l8/mullion-session-manager/issues/1437)) ([afd129e](https://github.com/s3ntin3l8/mullion-session-manager/commit/afd129e929305c062634f58243af102102ea9725))
* **sidebar:** collapsible Workspaces section and drop 'No sessions yet' ([4da5e97](https://github.com/s3ntin3l8/mullion-session-manager/commit/4da5e9775577b3d8145b0cfc159940869c0e5512))
* **sidebar:** collapsible Workspaces section and drop 'No sessions yet' ([#1474](https://github.com/s3ntin3l8/mullion-session-manager/issues/1474)) ([4da5e97](https://github.com/s3ntin3l8/mullion-session-manager/commit/4da5e9775577b3d8145b0cfc159940869c0e5512))
* **sidebar:** compact density also hides the working/idle now-line ([22cfb90](https://github.com/s3ntin3l8/mullion-session-manager/commit/22cfb901854b91fe227602d3c08a698faf148860))
* **sidebar:** compact density also hides the working/idle now-line ([#1475](https://github.com/s3ntin3l8/mullion-session-manager/issues/1475)) ([22cfb90](https://github.com/s3ntin3l8/mullion-session-manager/commit/22cfb901854b91fe227602d3c08a698faf148860))
* **sidebar:** surface what each session is doing with a now line and fold details ([6f3ac6c](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f3ac6c96d6f24ceef40fe6cd55095a11ddd774b))
* **sidebar:** surface what each session is doing with a now line and fold details ([#1467](https://github.com/s3ntin3l8/mullion-session-manager/issues/1467)) ([6f3ac6c](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f3ac6c96d6f24ceef40fe6cd55095a11ddd774b))


### Bug Fixes

* **bundle:** correct stale claims in shipped skills and MCP/CLI help text ([#1463](https://github.com/s3ntin3l8/mullion-session-manager/issues/1463)) ([1adbcda](https://github.com/s3ntin3l8/mullion-session-manager/commit/1adbcdaf6d74478e4e526c65ab1319115ad53860))
* **cli:** give the mullion CLI the same MULLION_SESSION_ID fallback as MCP ([#1471](https://github.com/s3ntin3l8/mullion-session-manager/issues/1471)) ([235e015](https://github.com/s3ntin3l8/mullion-session-manager/commit/235e015dd1a647d9a4bedcf69b59d8ac64ca2536))
* **deploy:** give install.sh a way to configure primary auth up front ([#1470](https://github.com/s3ntin3l8/mullion-session-manager/issues/1470)) ([8d00fac](https://github.com/s3ntin3l8/mullion-session-manager/commit/8d00fac1639f6c79ff51caae307dedce4b07c6ee))
* **mobile:** give the project Browser pane phone float-avoidance ([#1479](https://github.com/s3ntin3l8/mullion-session-manager/issues/1479)) ([d8c81ab](https://github.com/s3ntin3l8/mullion-session-manager/commit/d8c81abe4d93fe139a927a60ff065ab34ad1ad9a)), closes [#1452](https://github.com/s3ntin3l8/mullion-session-manager/issues/1452)
* **mobile:** picker edge cases from [#1438](https://github.com/s3ntin3l8/mullion-session-manager/issues/1438) review (float re-tile, missing project, search fields) ([#1450](https://github.com/s3ntin3l8/mullion-session-manager/issues/1450)) ([ff6fa0b](https://github.com/s3ntin3l8/mullion-session-manager/commit/ff6fa0b87174428edfc6dd8998ee917f517ca943))
* **notifications:** SessionTimeline marks its sessions read while active ([#1480](https://github.com/s3ntin3l8/mullion-session-manager/issues/1480)) ([0ed03e9](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ed03e95bcf91c17436e04a3696e8e789d406612)), closes [#1455](https://github.com/s3ntin3l8/mullion-session-manager/issues/1455)
* **sessions:** validate explicit model/smallModel on session create ([#1448](https://github.com/s3ntin3l8/mullion-session-manager/issues/1448)) ([0a83047](https://github.com/s3ntin3l8/mullion-session-manager/commit/0a830479cc2083e3e46aca951104f9e7ce7b0b57))
* **terminal:** stop Android autocomplete from re-sending the typed line ([#1421](https://github.com/s3ntin3l8/mullion-session-manager/issues/1421)) ([adf5c49](https://github.com/s3ntin3l8/mullion-session-manager/commit/adf5c4923c33d5eb0cffa118ea5f5d89e6896d09))
* **ui:** theme toggle keeps System; add a Task board palette entry ([#1449](https://github.com/s3ntin3l8/mullion-session-manager/issues/1449)) ([54af333](https://github.com/s3ntin3l8/mullion-session-manager/commit/54af3333a4c80ea44f2a51a9ef5b9931ed78dee7))

## [0.3.33](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.32...v0.3.33) (2026-09-26)


### Features

* improve AVD panel controls and gestures ([#1419](https://github.com/s3ntin3l8/mullion-session-manager/issues/1419)) ([d83a28d](https://github.com/s3ntin3l8/mullion-session-manager/commit/d83a28d48b1d51a26326c710e912f1e90b5b0bd1))

## [0.3.32](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.31...v0.3.32) (2026-09-26)


### Performance Improvements

* **devices:** downscale scrcpy stream, WebGL render, configurable emulator GPU ([#1417](https://github.com/s3ntin3l8/mullion-session-manager/issues/1417)) ([0816f4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/0816f4bcd6a08ef5e18815db77ef4769b4ce93aa))

## [0.3.31](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.30...v0.3.31) (2026-09-25)


### Bug Fixes

* **devices:** show video when a panel attaches to an already-streaming device ([#1414](https://github.com/s3ntin3l8/mullion-session-manager/issues/1414)) ([90637d0](https://github.com/s3ntin3l8/mullion-session-manager/commit/90637d06a8cb73ff25e2529b080c6e566d9a786c))

## [0.3.30](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.29...v0.3.30) (2026-09-25)


### Features

* allow spawn_child_session to target a sibling git worktree ([019d1af](https://github.com/s3ntin3l8/mullion-session-manager/commit/019d1af02efd72a0c49400471e5517c2475abfa6))
* auto-reconnect prompt when mDNS rediscovers a known device ([#1411](https://github.com/s3ntin3l8/mullion-session-manager/issues/1411)) ([2ab1155](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ab1155d9f80c6b7698e073a3a5de631e476c5da))
* backend mDNS device discovery + atomic pair-and-connect ([#1378](https://github.com/s3ntin3l8/mullion-session-manager/issues/1378)) ([#1381](https://github.com/s3ntin3l8/mullion-session-manager/issues/1381)) ([5afbfe0](https://github.com/s3ntin3l8/mullion-session-manager/commit/5afbfe05a1729b06bf49ecc0d2c4aab454149cdc))
* **devices:** hard-delete rows on DELETE and add start/stop lifecycle controls ([da53683](https://github.com/s3ntin3l8/mullion-session-manager/commit/da53683252bdcb5597eb1db1452742e4dd877c33))
* extend model selection to Claude Code, Codex, and agy adapters ([ac14985](https://github.com/s3ntin3l8/mullion-session-manager/commit/ac149858dede1ac5ecf77297012e301dfde4289b))
* filter available system images by variant/API/search and stack package path on its own row ([#1386](https://github.com/s3ntin3l8/mullion-session-manager/issues/1386)) ([42db97d](https://github.com/s3ntin3l8/mullion-session-manager/commit/42db97d6884a8b641399872d2575fc0468f076ca))
* frontend PairDeviceDialog + auto-discovery UI ([#1379](https://github.com/s3ntin3l8/mullion-session-manager/issues/1379)) ([#1383](https://github.com/s3ntin3l8/mullion-session-manager/issues/1383)) ([29045c2](https://github.com/s3ntin3l8/mullion-session-manager/commit/29045c2a7767ac0e05226746a7d49174fbb6cf1f))
* mobile key bar with sticky Ctrl, paste, copy view and in-bar mic ([#1396](https://github.com/s3ntin3l8/mullion-session-manager/issues/1396)) ([491a4bf](https://github.com/s3ntin3l8/mullion-session-manager/commit/491a4bfc1a3a63fb7bd5ebf6127b15733251a45f))
* phone session switcher replaces the mobile tab strip ([#1394](https://github.com/s3ntin3l8/mullion-session-manager/issues/1394)) ([ad48594](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad48594e9737a8ec92dbc08b1df60b6096a0c0ba))
* restart-required settings for boot-time env knobs (browser pool size, device discovery) ([53b336d](https://github.com/s3ntin3l8/mullion-session-manager/commit/53b336de3660b58ebe96fe986a23b0ca5308c3c9))
* **settings:** make polling, frame rate and log level configurable in the UI ([#1393](https://github.com/s3ntin3l8/mullion-session-manager/issues/1393)) ([e242f0b](https://github.com/s3ntin3l8/mullion-session-manager/commit/e242f0bcb6ae7d141cf991840070fe4be4a33509))
* **settings:** regroup settings into categorized sections ([#1390](https://github.com/s3ntin3l8/mullion-session-manager/issues/1390)) ([577108a](https://github.com/s3ntin3l8/mullion-session-manager/commit/577108a2f2d218f74b5f7db19c1e91bb3a0a3a17))


### Bug Fixes

* add containment barriers for CodeQL path-injection alerts ([#1397](https://github.com/s3ntin3l8/mullion-session-manager/issues/1397)) ([d279be9](https://github.com/s3ntin3l8/mullion-session-manager/commit/d279be9f3724b720b84a5c1a47942e6f45909461))
* **devices:** do not block AVD startup on systemd-run foreground exit ([#1404](https://github.com/s3ntin3l8/mullion-session-manager/issues/1404)) ([f365612](https://github.com/s3ntin3l8/mullion-session-manager/commit/f3656125f6f4f4cf86145cc9dbe245061583551c))
* **devices:** fail cleanly when DEVICE_SCRCPY_SERVER_PATH is unset ([#1410](https://github.com/s3ntin3l8/mullion-session-manager/issues/1410)) ([21c84f3](https://github.com/s3ntin3l8/mullion-session-manager/commit/21c84f3f64620347529f5544341ce766fbd9ef32))
* KebabMenu and PaneActionsMenu stay at a stale position on a window resize ([129fbc3](https://github.com/s3ntin3l8/mullion-session-manager/commit/129fbc3b7e27500df4e957beb869a27fd2976d05))
* keep toolbar dropdowns anchored when the iOS visual viewport pans ([#1401](https://github.com/s3ntin3l8/mullion-session-manager/issues/1401)) ([ad6717d](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad6717d2b5f74fc91615efb3f0a596f15cfe68b3)), closes [#1399](https://github.com/s3ntin3l8/mullion-session-manager/issues/1399)
* mobile layout overflow pushing the UI sideways and breaking tab scroll ([#1389](https://github.com/s3ntin3l8/mullion-session-manager/issues/1389)) ([189015f](https://github.com/s3ntin3l8/mullion-session-manager/commit/189015f8da8410dfa67cbfd1d24e31547381f3a7))
* **mobile:** pin app shell top to the panned iOS visual viewport ([#1387](https://github.com/s3ntin3l8/mullion-session-manager/issues/1387)) ([#1398](https://github.com/s3ntin3l8/mullion-session-manager/issues/1398)) ([7dd5e92](https://github.com/s3ntin3l8/mullion-session-manager/commit/7dd5e925dc37f4753402cea3bedc2c87795d0baa))
* **tasks:** hand off finished workers stuck behind a background shell job ([#1413](https://github.com/s3ntin3l8/mullion-session-manager/issues/1413)) ([6877e86](https://github.com/s3ntin3l8/mullion-session-manager/commit/6877e86c2583a927548a9f06611ae69f39545ed9))

## [0.3.29](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.28...v0.3.29) (2026-09-23)


### Bug Fixes

* parse Android CLI sdkmanager output and explain why Create AVD stays disabled ([#1376](https://github.com/s3ntin3l8/mullion-session-manager/issues/1376)) ([e47bdaa](https://github.com/s3ntin3l8/mullion-session-manager/commit/e47bdaa3ef08f5969e6d539493a2bfc583827564))

## [0.3.28](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.27...v0.3.28) (2026-09-22)


### Bug Fixes

* sdkmanager --sdk_root rejected, missing Pixel 8+ device profiles, and stale New-AVD image dropdown after install ([#1374](https://github.com/s3ntin3l8/mullion-session-manager/issues/1374)) ([3586ddf](https://github.com/s3ntin3l8/mullion-session-manager/commit/3586ddfbb99d6c569fdc04a0304696fb288c00b4))

## [0.3.27](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.26...v0.3.27) (2026-09-22)


### Bug Fixes

* remove phantom horizontal scrollbar in sidebar ([#1371](https://github.com/s3ntin3l8/mullion-session-manager/issues/1371)) ([08e2f5c](https://github.com/s3ntin3l8/mullion-session-manager/commit/08e2f5cb6f163f10bd0428495407cde7709b34c9))

## [0.3.26](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.25...v0.3.26) (2026-09-20)


### Features

* attach a physical Android device over wireless debugging ([#1349](https://github.com/s3ntin3l8/mullion-session-manager/issues/1349)) ([62fc63a](https://github.com/s3ntin3l8/mullion-session-manager/commit/62fc63ab0670cf2d07b60ec5d39cb9d7a48a36f7))
* create an AVD from the UI ([#1354](https://github.com/s3ntin3l8/mullion-session-manager/issues/1354)) ([befb8bb](https://github.com/s3ntin3l8/mullion-session-manager/commit/befb8bb385550530dd1b432c45ef861526408791))
* edit a physical device's adb address without recreating the row ([#1355](https://github.com/s3ntin3l8/mullion-session-manager/issues/1355)) ([b60c6eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/b60c6eb2c0ba0c1798b1a9dc3380c4ea94c0d474))
* explicit operator "Re-review" action for a stalled review agent ([#1362](https://github.com/s3ntin3l8/mullion-session-manager/issues/1362)) ([914c89e](https://github.com/s3ntin3l8/mullion-session-manager/commit/914c89e3519e4a0fd773ee1039e571619f531dd2))
* install, uninstall, and manage Android system images from the UI ([24759ab](https://github.com/s3ntin3l8/mullion-session-manager/commit/24759abd899535eb7e317fa2cd8edcc47b84d98e))
* polish tab chrome ([29a48aa](https://github.com/s3ntin3l8/mullion-session-manager/commit/29a48aa997870cbcc4f8e66712edd1853a1b3937))
* restyle the sign-in screen to match Mullion's design system ([#1351](https://github.com/s3ntin3l8/mullion-session-manager/issues/1351)) ([7e01d9f](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e01d9fbc954a068469edaf0a1893aefd9530103))


### Bug Fixes

* autoReturnTask doesn't reset claimedAt, so a returned worker can be budget-killed instantly ([#1359](https://github.com/s3ntin3l8/mullion-session-manager/issues/1359)) ([ed1bddf](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed1bddf8703eabb12f423ec1714567706fff0c6e))
* classify agy quota exhaustion as a rate_limit stop_failure (partial fix for [#1356](https://github.com/s3ntin3l8/mullion-session-manager/issues/1356)) ([#1364](https://github.com/s3ntin3l8/mullion-session-manager/issues/1364)) ([a18da3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/a18da3ffcae175372de067b5ca1fe7dbc25e4360))
* pin onSpawnError assertion in the fire-and-forget spawn() test (flaky on CI) ([#1367](https://github.com/s3ntin3l8/mullion-session-manager/issues/1367)) ([f00be36](https://github.com/s3ntin3l8/mullion-session-manager/commit/f00be36af48992a48a10d1dabd897addba217f0b))
* reject a second physical device row for an adb address already active ([#1353](https://github.com/s3ntin3l8/mullion-session-manager/issues/1353)) ([a9ede07](https://github.com/s3ntin3l8/mullion-session-manager/commit/a9ede07e9944e9f3523106d09c9f1ebe4d3fc522))
* surface CI-auto-return ([#755](https://github.com/s3ntin3l8/mullion-session-manager/issues/755)) is a silent no-op on the default GitHub App permission set ([#1361](https://github.com/s3ntin3l8/mullion-session-manager/issues/1361)) ([3ce9f32](https://github.com/s3ntin3l8/mullion-session-manager/commit/3ce9f327c60ffa2cce329f1b0fcf82e20c3fffa8))

## [0.3.25](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.24...v0.3.25) (2026-09-18)


### Features

* dashboard UI entry point for the Android device panel ([#1341](https://github.com/s3ntin3l8/mullion-session-manager/issues/1341)) ([4c9e796](https://github.com/s3ntin3l8/mullion-session-manager/commit/4c9e79694b3c329219f2e5e70b1285ac0de70dbb))


### Bug Fixes

* a silently-stalled review agent produces an unrecoverable inconclusive verdict ([233ecce](https://github.com/s3ntin3l8/mullion-session-manager/commit/233ecceeeb5cfc6ad8ca22702ac11868f6dd7ffe))
* propagate parent session model to spawned child sessions ([12f3741](https://github.com/s3ntin3l8/mullion-session-manager/commit/12f374116695f0a4d1e5c2c465bb51e74da87b16))
* **task-reconciler:** treat mergeable:null as blocked in attemptAutoApprove ([13f3a2a](https://github.com/s3ntin3l8/mullion-session-manager/commit/13f3a2a1eb7e30be048f23b99da9282509e55306))

## [0.3.24](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.23...v0.3.24) (2026-09-18)


### Features

* dashboard UI entry point for the Android device panel ([bca9c31](https://github.com/s3ntin3l8/mullion-session-manager/commit/bca9c31ddfe7b0a1bb6097f27478748784ee00da))
* implement systemic preventive measures for PR merge conflicts, coverage, and security ([#1330](https://github.com/s3ntin3l8/mullion-session-manager/issues/1330)) ([071ff25](https://github.com/s3ntin3l8/mullion-session-manager/commit/071ff2535ccb884a34f8b410d0e6595317cddf9c))
* let an authenticated dashboard session satisfy a direct preview navigation ([38d8353](https://github.com/s3ntin3l8/mullion-session-manager/commit/38d835336fc55ba76121fb87ba0959a56aa1ae9f))
* let user set priority order among enrolled SSH-agent bridges ([#1315](https://github.com/s3ntin3l8/mullion-session-manager/issues/1315)) ([3b0d7cd](https://github.com/s3ntin3l8/mullion-session-manager/commit/3b0d7cd6431d5f9a9dc5c966cdecf715f9abf5ae))
* native Android device panel — emulator/phone streaming, CLI, MCP ([#1324](https://github.com/s3ntin3l8/mullion-session-manager/issues/1324)) ([f96ca0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f96ca0e75e892621aa781d5ebf8a633a84d38aba))
* **preview:** detect 404/401/429 preview-proxy errors via CORS on the proxy's own error responses ([b94ab80](https://github.com/s3ntin3l8/mullion-session-manager/commit/b94ab801468d9c3dd8825f6f04607f429e6ee6f3))
* **preview:** PREVIEW_AUTH_REQUIRED's 401 is a dead end for bookmarked/direct preview navigation ([fa2ed50](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa2ed50937dcab1dbc1dfecd09b0e86eb84deba9))
* **preview:** surface a proxy error in the preview panel instead of a blank/raw-JSON frame ([1970cf5](https://github.com/s3ntin3l8/mullion-session-manager/commit/1970cf568969e1ebddca2c763766227d5a6efb62))
* reattach to a device's systemd scope that survived a Mullion restart ([1cb0a65](https://github.com/s3ntin3l8/mullion-session-manager/commit/1cb0a656b8d21938e552102113cacbd375a42839))
* **sessions:** let spawn_child_session deliver a real first-turn prompt ([#1333](https://github.com/s3ntin3l8/mullion-session-manager/issues/1333)) ([b5a48b8](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5a48b8a423e932dabe770b717fbab8c5e31446e))


### Bug Fixes

* **devices:** pre-reserve ports of active devices at DeviceManager construction ([d2def1e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d2def1e70602d0dfaf87d488921ed17c90ec0ae1))
* **preview:** strip framing headers on every preview response, not just success ([#1312](https://github.com/s3ntin3l8/mullion-session-manager/issues/1312)) ([169ea0c](https://github.com/s3ntin3l8/mullion-session-manager/commit/169ea0c56e75200129fd53a1c0ea341f2c56be30))
* SSH-agent bridge disconnects/reconnects with no logged reason ([c77d9a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/c77d9a0185680097483e1d4a780742fb5587f2c0))

## [0.3.23](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.22...v0.3.23) (2026-09-16)


### Features

* **hooks:** deny superpowers skills for codex Task Master workers ([#1300](https://github.com/s3ntin3l8/mullion-session-manager/issues/1300)) ([9d36fe3](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d36fe3adae70c03d3fd3cc77ddc6fb90036a0b3))
* **notifications:** scrollback-derived context for hookless silence events ([42bbf7c](https://github.com/s3ntin3l8/mullion-session-manager/commit/42bbf7c7eec640ee8875b713410cf50a3eb5f4d7))


### Bug Fixes

* **notifications:** a silence context read can surface stale alt-screen redraw bytes right after exiting alt-screen ([26ea181](https://github.com/s3ntin3l8/mullion-session-manager/commit/26ea181bff42ecf608dc076e950fa7b4a8d61cbf))
* **notifications:** narrow the alt-screen-exit watermark to the escape sequence's own end offset ([#1305](https://github.com/s3ntin3l8/mullion-session-manager/issues/1305)) ([5c8f324](https://github.com/s3ntin3l8/mullion-session-manager/commit/5c8f3242b7db9d21d19270e8a0ad02171d28fef9))

## [0.3.22](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.21...v0.3.22) (2026-09-15)


### Features

* **hooks:** forward and render lastAssistantMessage for codex/opencode ([#1286](https://github.com/s3ntin3l8/mullion-session-manager/issues/1286)) ([308c0e5](https://github.com/s3ntin3l8/mullion-session-manager/commit/308c0e581b1d5abf98a0cce953c87a36dd9a15ff))
* **notifications:** show live session status in the group header ([#1284](https://github.com/s3ntin3l8/mullion-session-manager/issues/1284)) ([62fea6b](https://github.com/s3ntin3l8/mullion-session-manager/commit/62fea6bc18449b605ae545ae11feb2cd2e61a85d))
* **notifications:** sticky group headers in the notification panel ([#1287](https://github.com/s3ntin3l8/mullion-session-manager/issues/1287)) ([ff3f942](https://github.com/s3ntin3l8/mullion-session-manager/commit/ff3f9425069cd6126cdd10a9d0a4fe1e833ee02c))
* **status:** plumb gatePrompt/questionHeader/promoteSummary/elicitationServer into sessionStatusDetail ([#1285](https://github.com/s3ntin3l8/mullion-session-manager/issues/1285)) ([46b60cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/46b60cc1296817d49325959ac49e40fa318722ad))


### Bug Fixes

* **mcp:** self-referencing tools break on auth-disabled hosts ([#1292](https://github.com/s3ntin3l8/mullion-session-manager/issues/1292)) ([6090dfc](https://github.com/s3ntin3l8/mullion-session-manager/commit/6090dfcb69b7d7bafb0e4ecd1627a5776a769184))

## [0.3.21](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.20...v0.3.21) (2026-09-15)


### Features

* add account and server resource monitoring ([#1278](https://github.com/s3ntin3l8/mullion-session-manager/issues/1278)) ([71430ac](https://github.com/s3ntin3l8/mullion-session-manager/commit/71430ac275dd3916723ec3d862329371d2955913))
* **security:** narrow scaffold-generate sandbox writable binds to minimal privilege ([#1280](https://github.com/s3ntin3l8/mullion-session-manager/issues/1280)) ([a8f6c5e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a8f6c5e263943304d72aabc586b2c7477e194ef3))

## [0.3.20](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.19...v0.3.20) (2026-09-13)


### Features

* **dock:** unify per-project columns into one shared rail and log pane ([#1276](https://github.com/s3ntin3l8/mullion-session-manager/issues/1276)) ([b2ba67d](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2ba67d2f05f98011ab67000fce09e1747825c4a))


### Bug Fixes

* **sessions:** clean up per-session workflow-conventions file on terminate ([#1275](https://github.com/s3ntin3l8/mullion-session-manager/issues/1275)) ([d443077](https://github.com/s3ntin3l8/mullion-session-manager/commit/d443077c9628fd23fb223d62a470fb89f1907432))

## [0.3.19](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.18...v0.3.19) (2026-09-13)


### Bug Fixes

* **auth:** prevent forward-auth state cookie clobbering on session expiry ([#1273](https://github.com/s3ntin3l8/mullion-session-manager/issues/1273)) ([03f3ec5](https://github.com/s3ntin3l8/mullion-session-manager/commit/03f3ec5a698f2a9057f7643ef4d1211dd668b9eb))

## [0.3.18](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.17...v0.3.18) (2026-09-12)


### Features

* **dock:** add a draggable divider between the two split-pane log panes ([#1268](https://github.com/s3ntin3l8/mullion-session-manager/issues/1268)) ([ffb7ba6](https://github.com/s3ntin3l8/mullion-session-manager/commit/ffb7ba6e29d7cc6a0a054030b406eb59593c375f))
* **dock:** master-detail layout — service rail + one log pane per column ([#1241](https://github.com/s3ntin3l8/mullion-session-manager/issues/1241)) ([20ed658](https://github.com/s3ntin3l8/mullion-session-manager/commit/20ed65830367ef006a6d4d7889ec9a1c51fea16b))
* **dock:** persist the selected rail row per column across reload ([#1258](https://github.com/s3ntin3l8/mullion-session-manager/issues/1258)) ([bcb7d78](https://github.com/s3ntin3l8/mullion-session-manager/commit/bcb7d784a23907a77e2e07765875df19373b0492)), closes [#1238](https://github.com/s3ntin3l8/mullion-session-manager/issues/1238)
* **dock:** pin a second log pane, gated on column width ([#1263](https://github.com/s3ntin3l8/mullion-session-manager/issues/1263)) ([55fdc5d](https://github.com/s3ntin3l8/mullion-session-manager/commit/55fdc5d39530568890b3ea6ee5a35aaa2901e686))
* **dock:** split build-only detection into independent buildable/pullable facts ([#1269](https://github.com/s3ntin3l8/mullion-session-manager/issues/1269)) ([bc3ede8](https://github.com/s3ntin3l8/mullion-session-manager/commit/bc3ede86f7b58f324e5780485acc28ab0f2cb9b1)), closes [#1243](https://github.com/s3ntin3l8/mullion-session-manager/issues/1243)
* **dock:** surface an orphaned dock session inline ([#1259](https://github.com/s3ntin3l8/mullion-session-manager/issues/1259)) ([b3e1b2c](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3e1b2cf90c7c7a4a3fa5369b2aea19bbf385659))


### Bug Fixes

* **dock:** add DB-level guard for stack-session identity ([#1257](https://github.com/s3ntin3l8/mullion-session-manager/issues/1257)) ([bb0b070](https://github.com/s3ntin3l8/mullion-session-manager/commit/bb0b07017e7eaba447416314342d21c780c199a7)), closes [#1223](https://github.com/s3ntin3l8/mullion-session-manager/issues/1223)
* **dock:** detect build-only services with a custom local tag ([#1252](https://github.com/s3ntin3l8/mullion-session-manager/issues/1252)) ([b0816a4](https://github.com/s3ntin3l8/mullion-session-manager/commit/b0816a4bcc6362ad6f55cdfd02b9fd312bfedcea))
* **sessions:** listOwnedScopes' systemctl spawn has no timeout ([#1266](https://github.com/s3ntin3l8/mullion-session-manager/issues/1266)) ([63508b6](https://github.com/s3ntin3l8/mullion-session-manager/commit/63508b63c616303e93c84ff2fa54675650e3cbbe))
* **sessions:** PATCH /api/sessions/:id rename can 500 on sessions_stack_identity_unique ([#1267](https://github.com/s3ntin3l8/mullion-session-manager/issues/1267)) ([5d3b186](https://github.com/s3ntin3l8/mullion-session-manager/commit/5d3b186684009d734df173e6f575884ad1aee98e))
* **sessions:** reject promote of a kind:"dock" session ([#1233](https://github.com/s3ntin3l8/mullion-session-manager/issues/1233)) ([#1245](https://github.com/s3ntin3l8/mullion-session-manager/issues/1245)) ([0ab1599](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ab15997e35a68e07f11400acedd930464068753))
* **ssh-agent:** buffer channel data/EOF arriving before a listener attaches ([#1250](https://github.com/s3ntin3l8/mullion-session-manager/issues/1250)) ([16fa37e](https://github.com/s3ntin3l8/mullion-session-manager/commit/16fa37ea8728d797aca8ad9f7a74dfdac5fe7832))
* **ssh-agent:** re-log a sustained fan-out ws-error streak, not just its first failure ([#1254](https://github.com/s3ntin3l8/mullion-session-manager/issues/1254)) ([0d900cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/0d900cbedf40ec9d872fb345af327af08ea216f5))
* **terminal:** don't let scrollback replay clobber the clipboard via OSC 52 ([#1251](https://github.com/s3ntin3l8/mullion-session-manager/issues/1251)) ([928aab0](https://github.com/s3ntin3l8/mullion-session-manager/commit/928aab0b22b6629cd8a05a25e98a1c9d6e2180a0))

## [0.3.17](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.16...v0.3.17) (2026-09-10)


### Features

* **notifications:** show what a session is doing, not just that it rang ([#1234](https://github.com/s3ntin3l8/mullion-session-manager/issues/1234)) ([16d1f4d](https://github.com/s3ntin3l8/mullion-session-manager/commit/16d1f4dc4cd844c2868955abb41c92d03a74c703))


### Bug Fixes

* **dock:** detect build-only services correctly and explain the disabled update check ([#1231](https://github.com/s3ntin3l8/mullion-session-manager/issues/1231)) ([09c2509](https://github.com/s3ntin3l8/mullion-session-manager/commit/09c25094a15bd125bfca66dad4a77034f1c2ae17))
* **dock:** serialize stack-session check-then-create ([#1225](https://github.com/s3ntin3l8/mullion-session-manager/issues/1225)) ([4ef9559](https://github.com/s3ntin3l8/mullion-session-manager/commit/4ef9559c834f1c3a465d599858d36064c65cb722))
* **mobile:** give the phone tab bar a visible scroll affordance ([#1224](https://github.com/s3ntin3l8/mullion-session-manager/issues/1224)) ([92718fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/92718fb92ca3a7da5fb04675dd6caafaa0056d1c))

## [0.3.16](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.15...v0.3.16) (2026-09-10)


### Features

* **bundle:** manual-session implement/review methodology skill ([#1214](https://github.com/s3ntin3l8/mullion-session-manager/issues/1214)) ([a07845f](https://github.com/s3ntin3l8/mullion-session-manager/commit/a07845f41725aae65d35db073042149d27d04376))
* **bundle:** ship a generic reviewer subagent ([#1213](https://github.com/s3ntin3l8/mullion-session-manager/issues/1213)) ([72a21cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/72a21cb29f2c370b3f69e1c33d38b18982c3ab5b))
* **projects:** distinct opt-out for post-scaffold conventions injection ([#1217](https://github.com/s3ntin3l8/mullion-session-manager/issues/1217)) ([d7019a0](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7019a023405ab6371576401f51d2488a4c2b793))
* **scaffold:** add worktree wizard question, persist answers so the wizard is re-runnable ([#1204](https://github.com/s3ntin3l8/mullion-session-manager/issues/1204)) ([d7f327c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7f327c20f60491f14bc98347921629cf570a1f3))
* **scaffold:** discoverability — post-create offer, never-scaffolded badge, kebab entry ([#1211](https://github.com/s3ntin3l8/mullion-session-manager/issues/1211)) ([6c26591](https://github.com/s3ntin3l8/mullion-session-manager/commit/6c26591b70579e73fa6b2ad57132dfe67eebdcea))
* **scaffold:** drift detection + per-project opt-out toggle for committed conventions ([#1206](https://github.com/s3ntin3l8/mullion-session-manager/issues/1206)) ([e64d35e](https://github.com/s3ntin3l8/mullion-session-manager/commit/e64d35ee8b5b4d6957e57dd7e524017e4b58d1b7))


### Bug Fixes

* exclude bot-authored PRs by author, not actor; correct guard comment ([#1218](https://github.com/s3ntin3l8/mullion-session-manager/issues/1218)) ([d65546b](https://github.com/s3ntin3l8/mullion-session-manager/commit/d65546b223c505b3417e3b9a1b9f82493ab2b928))
* **ui:** update two copy strings left stale by issue [#942](https://github.com/s3ntin3l8/mullion-session-manager/issues/942) ([#1220](https://github.com/s3ntin3l8/mullion-session-manager/issues/1220)) ([d74ec0d](https://github.com/s3ntin3l8/mullion-session-manager/commit/d74ec0d1ff21594471485db2f8a15d2386fef3c7))

## [0.3.15](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.14...v0.3.15) (2026-09-09)


### Features

* **scaffold:** deliver the project reviewer to codex as a skill ([#1188](https://github.com/s3ntin3l8/mullion-session-manager/issues/1188)) ([6479879](https://github.com/s3ntin3l8/mullion-session-manager/commit/6479879fc4daed5cf9286905f45e9aa1b894be4f))


### Bug Fixes

* **dock:** stop log-streaming resize, fix the third log window, and survive workspace switch ([#1196](https://github.com/s3ntin3l8/mullion-session-manager/issues/1196)) ([c768006](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7680063b5c0f901ad5014644d95de9690ddbc7d))
* **hook-adapters:** prevent codex's directory-trust prompt from hanging skip-permissions sessions ([#1195](https://github.com/s3ntin3l8/mullion-session-manager/issues/1195)) ([26c3511](https://github.com/s3ntin3l8/mullion-session-manager/commit/26c351141e1f22f6375357767c05e45cbfd08e41))
* **scaffold:** thread this install's own workflow conventions into the scaffold ([#1200](https://github.com/s3ntin3l8/mullion-session-manager/issues/1200)) ([1d15e83](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d15e83462650c5307ed490a18700dc43df0e0a9))
* **ssh-agent-bridge:** correct Linux pairing/run hints that assume 'mullion' is on PATH ([#1187](https://github.com/s3ntin3l8/mullion-session-manager/issues/1187)) ([140f94b](https://github.com/s3ntin3l8/mullion-session-manager/commit/140f94bd7202c33e1fc80a4ed2d40d63e65fd1fd))
* **ssh-agent:** helper run --detach stops the Windows autostart console window from killing the helper ([#1191](https://github.com/s3ntin3l8/mullion-session-manager/issues/1191)) ([6ac77fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/6ac77fd63b110da81f89066744ca9188dc74fae0))

## [0.3.14](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.13...v0.3.14) (2026-09-09)


### Bug Fixes

* **dock:** stop a dock terminal's own resize from inflating its container ([#1185](https://github.com/s3ntin3l8/mullion-session-manager/issues/1185)) ([e80b3f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/e80b3f485116a8191e1b2e542b833d7fe40d8707))
* **terminal:** join opencode's word-wrapped URLs instead of truncating ([#1184](https://github.com/s3ntin3l8/mullion-session-manager/issues/1184)) ([a462928](https://github.com/s3ntin3l8/mullion-session-manager/commit/a462928c37e8442192c0069d70719f189e8ccfec))

## [0.3.13](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.12...v0.3.13) (2026-09-08)


### Features

* **installer:** brand the Windows and macOS helper installers with our logo ([#1174](https://github.com/s3ntin3l8/mullion-session-manager/issues/1174)) ([041a968](https://github.com/s3ntin3l8/mullion-session-manager/commit/041a96888080925e43e8d49a1655b0ce438b4f21))


### Bug Fixes

* **dock:** one session per dock control ([#1181](https://github.com/s3ntin3l8/mullion-session-manager/issues/1181)) ([6be6206](https://github.com/s3ntin3l8/mullion-session-manager/commit/6be6206c46a76e3dffff7d24b3374b2648a58936))
* **dock:** stop a stack rebuild resizing every monitor in its group ([#1176](https://github.com/s3ntin3l8/mullion-session-manager/issues/1176)) ([fbe20da](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbe20da583314238851255019917065b5f9e517f))
* **dock:** stop the dock service-actions menu rendering 1000+px tall ([#1173](https://github.com/s3ntin3l8/mullion-session-manager/issues/1173)) ([240ceef](https://github.com/s3ntin3l8/mullion-session-manager/commit/240ceef932ef48a7eaf5bb9f1318a36d0bf9965e))
* **dock:** terminal chrome and font-fit in dock monitors ([#1180](https://github.com/s3ntin3l8/mullion-session-manager/issues/1180)) ([0e9e3e0](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e9e3e0b21a6566b81daf349eb90bb6eea57ab17))
* **ssh-agent-bridge:** fix Windows/laptop UX gaps in helper pairing ([#1175](https://github.com/s3ntin3l8/mullion-session-manager/issues/1175)) ([2e88f13](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e88f13f80826620391c38ca62f6d1d121fa9a13))
* **workspaces:** stop the dock lagging up to 4s behind a workspace switch ([#1178](https://github.com/s3ntin3l8/mullion-session-manager/issues/1178)) ([3720464](https://github.com/s3ntin3l8/mullion-session-manager/commit/37204645374bc18d12723e27f8d5ff0c4bd8fdca))

## [0.3.12](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.11...v0.3.12) (2026-09-08)


### Features

* **session-process:** namespace scope unit names per Mullion instance ([#1171](https://github.com/s3ntin3l8/mullion-session-manager/issues/1171)) ([0c2a850](https://github.com/s3ntin3l8/mullion-session-manager/commit/0c2a8503d7ca0e6be5f8c987c0b103a710f1c0ea))

## [0.3.11](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.10...v0.3.11) (2026-09-07)


### Features

* **bundle-sync:** fan out re-enable to registered agent hosts ([#1151](https://github.com/s3ntin3l8/mullion-session-manager/issues/1151)) ([13853a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/13853a331bb21598d49dfdd9542f104d18807a67))
* **scaffold-generate:** detect generation turns that didn't read the repo ([#1145](https://github.com/s3ntin3l8/mullion-session-manager/issues/1145)) ([#1168](https://github.com/s3ntin3l8/mullion-session-manager/issues/1168)) ([f7e5c42](https://github.com/s3ntin3l8/mullion-session-manager/commit/f7e5c4269b7ed356039182a137bca873f71ce557))
* **scaffold-generate:** surface unsandboxed status and include Workflow Conventions in prompt ([#1144](https://github.com/s3ntin3l8/mullion-session-manager/issues/1144), [#1159](https://github.com/s3ntin3l8/mullion-session-manager/issues/1159), [#1115](https://github.com/s3ntin3l8/mullion-session-manager/issues/1115)) ([#1167](https://github.com/s3ntin3l8/mullion-session-manager/issues/1167)) ([e49dba8](https://github.com/s3ntin3l8/mullion-session-manager/commit/e49dba8cda66dfc9a8b9c57148c94754dcd1ab83))
* **security:** add an opt-out for scaffold-generate's bwrap sandboxing ([#1161](https://github.com/s3ntin3l8/mullion-session-manager/issues/1161)) ([e613471](https://github.com/s3ntin3l8/mullion-session-manager/commit/e61347192907180bf2e9a61692f529e34d68d640))
* **voice:** make the dictation push-to-talk hotkey configurable ([#1160](https://github.com/s3ntin3l8/mullion-session-manager/issues/1160)) ([3c51058](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c51058e076424134218c5844eeac8f04c698c75))


### Bug Fixes

* **installer:** refuse non-SEA Windows and thread --insecure flag ([#1147](https://github.com/s3ntin3l8/mullion-session-manager/issues/1147)) ([#1166](https://github.com/s3ntin3l8/mullion-session-manager/issues/1166)) ([c345408](https://github.com/s3ntin3l8/mullion-session-manager/commit/c34540815e0a318ac131d559efea700d457b671b))
* **pty-manager:** apply requested cols/rows when reattaching to a dead session ([#1169](https://github.com/s3ntin3l8/mullion-session-manager/issues/1169)) ([729f606](https://github.com/s3ntin3l8/mullion-session-manager/commit/729f606afb71be90ab00452fa2f7d92433c6539b)), closes [#1156](https://github.com/s3ntin3l8/mullion-session-manager/issues/1156)
* **pty-manager:** persist alt-screen/mouse-tracking state across a backend restart ([#1158](https://github.com/s3ntin3l8/mullion-session-manager/issues/1158)) ([ab6ef86](https://github.com/s3ntin3l8/mullion-session-manager/commit/ab6ef866cc015c352810b39125e09f757aaeb3e4))
* **pty-manager:** track bracketed paste mode across reattach and restart ([#1155](https://github.com/s3ntin3l8/mullion-session-manager/issues/1155)) ([#1163](https://github.com/s3ntin3l8/mullion-session-manager/issues/1163)) ([d0eace9](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0eace9d382dc647bde3a806d438420aebcfca18))
* **scaffold-generate:** make agy's generation turn actually work ([#1152](https://github.com/s3ntin3l8/mullion-session-manager/issues/1152)) ([91eedbd](https://github.com/s3ntin3l8/mullion-session-manager/commit/91eedbd83e17ae282eaad53602daab1cdd979875))
* **scaffold:** stamp scaffolded files and make the committed-scaffold gate identity- and host-aware ([#1150](https://github.com/s3ntin3l8/mullion-session-manager/issues/1150)) ([6dda478](https://github.com/s3ntin3l8/mullion-session-manager/commit/6dda4789d1e660985c7a5276d1a7cdc2d5d25ddf))
* **session-process:** resolve scope ownership by dtach socket path ([#1170](https://github.com/s3ntin3l8/mullion-session-manager/issues/1170)) ([6081e46](https://github.com/s3ntin3l8/mullion-session-manager/commit/6081e4615d4bcacdb1f0d00d28c7d8b9c6b6cb70))
* **ssh-agent:** Windows helper install/pairing UX and diagnosability ([#1149](https://github.com/s3ntin3l8/mullion-session-manager/issues/1149)) ([33e0739](https://github.com/s3ntin3l8/mullion-session-manager/commit/33e0739fdfc672ac8b50ab15abca6bfd9428ea5f))
* **terminal:** reconstruct URLs hard-wrapped across rows by agent TUIs ([#1162](https://github.com/s3ntin3l8/mullion-session-manager/issues/1162)) ([d5398d2](https://github.com/s3ntin3l8/mullion-session-manager/commit/d5398d2b5aef6debc0b3d47d6a6e02ddc44fcf1e))

## [0.3.10](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.9...v0.3.10) (2026-09-07)


### Bug Fixes

* guard SourceControlSection against a render-phase infinite loop ([#1136](https://github.com/s3ntin3l8/mullion-session-manager/issues/1136)) ([#1139](https://github.com/s3ntin3l8/mullion-session-manager/issues/1139)) ([cd1b70d](https://github.com/s3ntin3l8/mullion-session-manager/commit/cd1b70d419b234af3bf1eadb00dd3488bddb3589))
* **test:** stop pty-manager-file-change-ignore.test.ts leaking real systemd scopes ([#1142](https://github.com/s3ntin3l8/mullion-session-manager/issues/1142)) ([a0abad4](https://github.com/s3ntin3l8/mullion-session-manager/commit/a0abad48178c43179e3022acd63169a9cbf411df))

## [0.3.9](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.8...v0.3.9) (2026-09-07)


### Features

* **bundle-sync:** add status/resync/remove surface for issues [#944](https://github.com/s3ntin3l8/mullion-session-manager/issues/944)/[#945](https://github.com/s3ntin3l8/mullion-session-manager/issues/945) ([#1085](https://github.com/s3ntin3l8/mullion-session-manager/issues/1085)) ([fbc690f](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbc690f4230feb01af9d11d7cac800a9b85f15fe))
* **bundle-sync:** agent-host query/remove surface ([#1129](https://github.com/s3ntin3l8/mullion-session-manager/issues/1129)) ([88b9a90](https://github.com/s3ntin3l8/mullion-session-manager/commit/88b9a905f6d0678faf8e5abbc33ef7f473fd1f48))
* **bundle,tasks:** add task-reviewer skill and thread rounds-remaining into the review prompt ([#955](https://github.com/s3ntin3l8/mullion-session-manager/issues/955)) ([#1109](https://github.com/s3ntin3l8/mullion-session-manager/issues/1109)) ([f2a434a](https://github.com/s3ntin3l8/mullion-session-manager/commit/f2a434a09846cd3a141035c591a42e95ea5c7758))
* **bundle,tasks:** add task-worker skill and make the unattended rule unconditional ([#964](https://github.com/s3ntin3l8/mullion-session-manager/issues/964)) ([#1105](https://github.com/s3ntin3l8/mullion-session-manager/issues/1105)) ([f718c2f](https://github.com/s3ntin3l8/mullion-session-manager/commit/f718c2fda3c7ae044cdd0aef6ef37020f2336175))
* decompose agent guide into inert bundle skills ([#1011](https://github.com/s3ntin3l8/mullion-session-manager/issues/1011)) ([ad6ac4c](https://github.com/s3ntin3l8/mullion-session-manager/commit/ad6ac4ca3c2ef194922d08ac8b5cf672407f6b85))
* **dock:** group discovered services by compose project and hoist stack actions ([#1110](https://github.com/s3ntin3l8/mullion-session-manager/issues/1110)) ([5d5ec0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/5d5ec0e771df340cb53182a09a1e6d8d357f0151))
* expand and correct the taskmaster-issues skill ([#1031](https://github.com/s3ntin3l8/mullion-session-manager/issues/1031)) ([26cc554](https://github.com/s3ntin3l8/mullion-session-manager/commit/26cc55413527dc426ab17bb103df9b11d0623072))
* **host-git,project-setup:** support writing scaffold file content on a remote host ([#1102](https://github.com/s3ntin3l8/mullion-session-manager/issues/1102)) ([0adde87](https://github.com/s3ntin3l8/mullion-session-manager/commit/0adde87ff670318e3d259ea91b8b8e4e3be825fd))
* host-local content sync for bundle skills/agents ([#941](https://github.com/s3ntin3l8/mullion-session-manager/issues/941)) ([#1066](https://github.com/s3ntin3l8/mullion-session-manager/issues/1066)) ([d10da9b](https://github.com/s3ntin3l8/mullion-session-manager/commit/d10da9b685c6ee76062cb5d39b3caa40a96bc4ce))
* minimal dynamic SessionStart push (tier-0), all four CLIs ([#1024](https://github.com/s3ntin3l8/mullion-session-manager/issues/1024)) ([9efd564](https://github.com/s3ntin3l8/mullion-session-manager/commit/9efd564419575fc3ec86c2a4c41e04a3bd502b30))
* **project-setup:** run /setup/generate's agent turn on the owning host ([#1134](https://github.com/s3ntin3l8/mullion-session-manager/issues/1134)) ([70e3e3b](https://github.com/s3ntin3l8/mullion-session-manager/commit/70e3e3b640c81501a11d9caedc51a51ce9fa2ddc))
* **projects:** auto-enable Conventional Commits titles for release-please repos ([#1037](https://github.com/s3ntin3l8/mullion-session-manager/issues/1037)) ([fe8819c](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe8819ceb76cdf2ab67102c4a86fd914bf6f31fb))
* **projects:** re-check release-please detection when a repo adopts it later ([#1034](https://github.com/s3ntin3l8/mullion-session-manager/issues/1034)) ([#1042](https://github.com/s3ntin3l8/mullion-session-manager/issues/1042)) ([a7843c3](https://github.com/s3ntin3l8/mullion-session-manager/commit/a7843c37d8233ff8c2aca5ca0b27c591cea10e71))
* **scaffold,bundle-sync:** stop double-delivering scaffolded content and converge Claude Code/opencode bundle removal onto next launch ([#1095](https://github.com/s3ntin3l8/mullion-session-manager/issues/1095)) ([941a6c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/941a6c16dc3ab88a20dbb786345aba979ffeef34))
* **scaffold:** diff-aware refresh for /setup/generate, verify agent sandboxing ([#1082](https://github.com/s3ntin3l8/mullion-session-manager/issues/1082), [#1081](https://github.com/s3ntin3l8/mullion-session-manager/issues/1081)) ([#1096](https://github.com/s3ntin3l8/mullion-session-manager/issues/1096)) ([72c9898](https://github.com/s3ntin3l8/mullion-session-manager/commit/72c98989f281e4a9ad9ebcbdc31e6f4c0e94f519))
* **scaffold:** write workflow conventions into a scaffolded AGENTS.md ([#1114](https://github.com/s3ntin3l8/mullion-session-manager/issues/1114)) ([be3cfd1](https://github.com/s3ntin3l8/mullion-session-manager/commit/be3cfd1dcbb96e1efcd1d16aab996e40c30b0bc5))
* **security:** real process-level sandboxing for scaffold-generate's agent turn ([#1132](https://github.com/s3ntin3l8/mullion-session-manager/issues/1132)) ([1844524](https://github.com/s3ntin3l8/mullion-session-manager/commit/1844524e7a89601f8e7e135a79dcdfc7dac89b93))
* **sessions:** add global workflow conventions text + wizard ([#937](https://github.com/s3ntin3l8/mullion-session-manager/issues/937)) ([#1067](https://github.com/s3ntin3l8/mullion-session-manager/issues/1067)) ([d56db0c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d56db0ce29a475dcebd1ab5e1283eedfae9bd388))
* **settings:** add bundle sync status/re-sync/remove panel ([#944](https://github.com/s3ntin3l8/mullion-session-manager/issues/944), [#945](https://github.com/s3ntin3l8/mullion-session-manager/issues/945)) ([#1086](https://github.com/s3ntin3l8/mullion-session-manager/issues/1086)) ([c687f36](https://github.com/s3ntin3l8/mullion-session-manager/commit/c687f36f234b1d45c15572e58b1b0cc8a396b617))
* **skills:** discover agy's global agents dir for Skills Manager ([#1080](https://github.com/s3ntin3l8/mullion-session-manager/issues/1080)) ([#1093](https://github.com/s3ntin3l8/mullion-session-manager/issues/1093)) ([4b7fbea](https://github.com/s3ntin3l8/mullion-session-manager/commit/4b7fbeac665b01fe11174450312a834e0d95a1bc))
* **ssh-agent:** add --insecure flag for self-signed/TLS proxy deployments ([#1064](https://github.com/s3ntin3l8/mullion-session-manager/issues/1064)) ([27edefe](https://github.com/s3ntin3l8/mullion-session-manager/commit/27edefeb5fc8d5fb3b996291138247e63871e64d))
* **ssh-agent:** add architecture check to macOS .pkg build script ([#1063](https://github.com/s3ntin3l8/mullion-session-manager/issues/1063)) ([4c2259d](https://github.com/s3ntin3l8/mullion-session-manager/commit/4c2259d0b19a2b808f5e4d1af2e6271e47103f7a))
* **ssh-agent:** detect ambient SSH_AUTH_SOCK in macOS postinstall ([#1084](https://github.com/s3ntin3l8/mullion-session-manager/issues/1084)) ([7b65b95](https://github.com/s3ntin3l8/mullion-session-manager/commit/7b65b95b38b8e46ff418cfdbf10ae57cea8530b2))
* **ssh-agent:** honor Retry-After header on 429 renewal ([#1075](https://github.com/s3ntin3l8/mullion-session-manager/issues/1075)) ([0277255](https://github.com/s3ntin3l8/mullion-session-manager/commit/0277255bd8d69496093bf8991f687536b70e455e))
* **tasks:** a PR-title lint failure shouldn't burn a worker's auto-return round ([#1035](https://github.com/s3ntin3l8/mullion-session-manager/issues/1035)) ([#1044](https://github.com/s3ntin3l8/mullion-session-manager/issues/1044)) ([8167ae0](https://github.com/s3ntin3l8/mullion-session-manager/commit/8167ae0f3b286f07f9ba142d372504a78dce3ca8))
* **tasks:** add rate-limit grace window for Task Master ([#1027](https://github.com/s3ntin3l8/mullion-session-manager/issues/1027)) ([d0f667e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0f667e7a1349fe93500421dce2a8e01ed44c8ca))
* **tasks:** add worker self-review to the Task Master worker contract ([#1012](https://github.com/s3ntin3l8/mullion-session-manager/issues/1012)) ([121901c](https://github.com/s3ntin3l8/mullion-session-manager/commit/121901c5b626043835117ba5b63a4a08ca28c7d4))
* **tasks:** archive done tasks once their PR is merged ([#1026](https://github.com/s3ntin3l8/mullion-session-manager/issues/1026)) ([f8b6a3d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8b6a3d4e1b496b1c90663b4f8c0f9398f975a15))
* **tasks:** give a worker's prompt its issue comments and parent-epic context ([#1025](https://github.com/s3ntin3l8/mullion-session-manager/issues/1025)) ([c8df759](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8df759089fb7d16d3fe96c8324fe642e66160f7))
* **tasks:** re-review a capped task after an out-of-band human push ([#1041](https://github.com/s3ntin3l8/mullion-session-manager/issues/1041)) ([73c78f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/73c78f4b9271b15afc4197c64131a8975a5ce58c))
* **tasks:** warn before Approve closes a tracking epic with open sub-issues ([#1020](https://github.com/s3ntin3l8/mullion-session-manager/issues/1020)) ([#1045](https://github.com/s3ntin3l8/mullion-session-manager/issues/1045)) ([43b85a4](https://github.com/s3ntin3l8/mullion-session-manager/commit/43b85a41838cd1d715eb16b2eec2a948b526997a))
* **terminal:** add browser-based voice dictation (push-to-talk) ([#1126](https://github.com/s3ntin3l8/mullion-session-manager/issues/1126)) ([c854012](https://github.com/s3ntin3l8/mullion-session-manager/commit/c854012adda7791fb1cda0964b833a209a139a4f))


### Bug Fixes

* 429 client breaker should gate on the shared bucket, not the URL key ([a41ed1e](https://github.com/s3ntin3l8/mullion-session-manager/commit/a41ed1e849fa5c7cf85f28acdee1b0ad1ed340ce))
* **bundle-sync:** orphan discovery for AGENT_TARGETS ([#1127](https://github.com/s3ntin3l8/mullion-session-manager/issues/1127)) ([7143ab7](https://github.com/s3ntin3l8/mullion-session-manager/commit/7143ab71245d86fdbe6fedafc9f50ab21dec6cf6))
* **bundle-sync:** prune marker-carrying orphan skill dirs with no manifest entry ([#947](https://github.com/s3ntin3l8/mullion-session-manager/issues/947)) ([#1091](https://github.com/s3ntin3l8/mullion-session-manager/issues/1091)) ([434b575](https://github.com/s3ntin3l8/mullion-session-manager/commit/434b575ac27af7aaf200f84981988fecb7baa13f))
* **bundle-sync:** thread injectMullionBundle to agent hosts, guard plugin registration ([#1089](https://github.com/s3ntin3l8/mullion-session-manager/issues/1089)) ([#1092](https://github.com/s3ntin3l8/mullion-session-manager/issues/1092)) ([666bd09](https://github.com/s3ntin3l8/mullion-session-manager/commit/666bd0941df35a1451dafb560f70f9c7b7924e5b))
* **ci:** add end-to-end mullion helper run test for macOS ([#1094](https://github.com/s3ntin3l8/mullion-session-manager/issues/1094)) ([1088798](https://github.com/s3ntin3l8/mullion-session-manager/commit/1088798fab28b3fcb4b9c33e9bc8c882bde95081))
* **dock:** keep the Docker kebab reachable and open it upward ([#1108](https://github.com/s3ntin3l8/mullion-session-manager/issues/1108)) ([5e503e6](https://github.com/s3ntin3l8/mullion-session-manager/commit/5e503e687eb02ce4430df066c16d78c89db49437))
* exempt static assets from the rate limiter, batch git-refs, dedupe reloads ([#1017](https://github.com/s3ntin3l8/mullion-session-manager/issues/1017)) ([15dd6af](https://github.com/s3ntin3l8/mullion-session-manager/commit/15dd6afbe90352086391636a65b673765131801a))
* **github-write:** RELEASE_WORKFLOW_FILENAMES misses repos naming their workflow release.yml ([#1033](https://github.com/s3ntin3l8/mullion-session-manager/issues/1033)) ([#1043](https://github.com/s3ntin3l8/mullion-session-manager/issues/1043)) ([b95f1e4](https://github.com/s3ntin3l8/mullion-session-manager/commit/b95f1e4b1c69170aa0058ba788eb4c69f3ef0044))
* remove model badges from tab/sidebar, show model in kebab menu ([#1019](https://github.com/s3ntin3l8/mullion-session-manager/issues/1019)) ([45ca281](https://github.com/s3ntin3l8/mullion-session-manager/commit/45ca28170b6432e4fc5dbfcc90113bb7ac03c157))
* retriable lazy() wrapper so pane Reload can recover a rejected chunk load ([#1032](https://github.com/s3ntin3l8/mullion-session-manager/issues/1032)) ([81d132d](https://github.com/s3ntin3l8/mullion-session-manager/commit/81d132df7621464dad840d655159147be634f8f9))
* root crash screen copy, error detail, and retriable lazy panels ([#1022](https://github.com/s3ntin3l8/mullion-session-manager/issues/1022)) ([d67aa76](https://github.com/s3ntin3l8/mullion-session-manager/commit/d67aa76f958e5c120a7c8d786b13fae70bd6dd47))
* **scaffold:** gate on any committed scaffold, not the stamped slug ([#1122](https://github.com/s3ntin3l8/mullion-session-manager/issues/1122)) ([9a5c02a](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a5c02a9ca23cf02c4247c64e0022c8111b8900e))
* **ssh-agent:** add missing WebSocket error handler on bridge route ([#1062](https://github.com/s3ntin3l8/mullion-session-manager/issues/1062)) ([1146f73](https://github.com/s3ntin3l8/mullion-session-manager/commit/1146f739664f78c0729430192fb0dc86da6218d2))
* **ssh-agent:** bound openSockets Set and add pickBridge health check ([#1076](https://github.com/s3ntin3l8/mullion-session-manager/issues/1076)) ([2ae9bac](https://github.com/s3ntin3l8/mullion-session-manager/commit/2ae9bacfc2680582c1c96a7104743518888bbd94))
* **ssh-agent:** close TOCTOU gap in bridge revocation ([#1078](https://github.com/s3ntin3l8/mullion-session-manager/issues/1078)) ([479470b](https://github.com/s3ntin3l8/mullion-session-manager/commit/479470b4152ba334c603c59cce23f0a4031f8bb8))
* **ssh-agent:** harden SEA build and add unhandledRejection handler ([#1073](https://github.com/s3ntin3l8/mullion-session-manager/issues/1073)) ([48cd23b](https://github.com/s3ntin3l8/mullion-session-manager/commit/48cd23bd05c48224414fca6944ebed1c1b5c51d1))
* **ssh-agent:** improve macOS .pkg postinstall with binary check and Gatekeeper guidance ([#1065](https://github.com/s3ntin3l8/mullion-session-manager/issues/1065)) ([9aea1fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/9aea1fdd15c0d0c8fce2f7da3601f393fbd3d047))
* **ssh-agent:** validate baseUrl and bound allocateChannelId loop ([#1074](https://github.com/s3ntin3l8/mullion-session-manager/issues/1074)) ([85e38a7](https://github.com/s3ntin3l8/mullion-session-manager/commit/85e38a70b42f5822c4f2ffe85038376a963e06f5))
* **tasks:** force-delete a failed task (Abandon) past the preserved-branch guard ([#1018](https://github.com/s3ntin3l8/mullion-session-manager/issues/1018)) ([765e129](https://github.com/s3ntin3l8/mullion-session-manager/commit/765e1297624da133ca6662b0fbab85cd904f25b8))
* **tasks:** guard against dispatching a tracking-epic issue to a worker ([#1023](https://github.com/s3ntin3l8/mullion-session-manager/issues/1023)) ([f0699c4](https://github.com/s3ntin3l8/mullion-session-manager/commit/f0699c430be67986fd83328dfde9c99dd2f4b217))
* **tasks:** round-cap banner claims "needs a human" before the machine stops ([#1040](https://github.com/s3ntin3l8/mullion-session-manager/issues/1040)) ([f9bfde2](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9bfde21cfb248c7baad094a1812ba2b54f81e0f))
* **tasks:** salvage WIP commits for remote-hosted tasks ([#1125](https://github.com/s3ntin3l8/mullion-session-manager/issues/1125)) ([f25023a](https://github.com/s3ntin3l8/mullion-session-manager/commit/f25023ace2210911359c8f8cb85f38f3fac11fa8))
* **tasks:** session-death's worktree removal races an in-flight re-seed ([0696f69](https://github.com/s3ntin3l8/mullion-session-manager/commit/0696f695ec8367abace888dadc106339bf74d749))
* **test:** give the multi-host self-registers test a real timeout ([#1070](https://github.com/s3ntin3l8/mullion-session-manager/issues/1070)) ([24b398a](https://github.com/s3ntin3l8/mullion-session-manager/commit/24b398a5485f5583c23c1a5a258f84badfe13836))

## [0.3.8](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.7...v0.3.8) (2026-09-03)


### Bug Fixes

* **settings:** Models pane crash and broken persistence ([#957](https://github.com/s3ntin3l8/mullion-session-manager/issues/957)/[#958](https://github.com/s3ntin3l8/mullion-session-manager/issues/958)) ([#996](https://github.com/s3ntin3l8/mullion-session-manager/issues/996)) ([f930d5f](https://github.com/s3ntin3l8/mullion-session-manager/commit/f930d5f72bee608197aad7d906614a12bc95902d))
* **tasks:** re-seed vs. session-death ([#1001](https://github.com/s3ntin3l8/mullion-session-manager/issues/1001)) ([411d958](https://github.com/s3ntin3l8/mullion-session-manager/commit/411d9580528f3c2f915f1ec9470d8f870774010c))

## [0.3.7](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.6...v0.3.7) (2026-09-03)


### Features

* AGENTS.md leads — retire content mirrors, redesign DB briefing as a pinned note ([#971](https://github.com/s3ntin3l8/mullion-session-manager/issues/971)) ([140948a](https://github.com/s3ntin3l8/mullion-session-manager/commit/140948a763b9f3d94be52dc3f7c5b719bb24b898))
* AGENTS.md leads, part 2 — CLAUDE.md imports it, GEMINI.md retired ([#980](https://github.com/s3ntin3l8/mullion-session-manager/issues/980)) ([4e309ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/4e309eabe960eb6fb88243bea190d606d71696bb))
* configurable opencode model selection ([#957](https://github.com/s3ntin3l8/mullion-session-manager/issues/957), [#958](https://github.com/s3ntin3l8/mullion-session-manager/issues/958)) ([#961](https://github.com/s3ntin3l8/mullion-session-manager/issues/961)) ([b1ef580](https://github.com/s3ntin3l8/mullion-session-manager/commit/b1ef5809f7b5ff4babfdac04f2dbf437b1ae122a))
* **tasks:** descriptive task branch names (mullion/task-&lt;id&gt;-&lt;slug&gt;) ([#994](https://github.com/s3ntin3l8/mullion-session-manager/issues/994)) ([fe4a157](https://github.com/s3ntin3l8/mullion-session-manager/commit/fe4a157c51c2587ba10f3e5451093bb52246be3e))
* **tasks:** sequential review phase — undraft on internal convergence, gate auto-approve on the external verdict ([#989](https://github.com/s3ntin3l8/mullion-session-manager/issues/989)) ([6daa15a](https://github.com/s3ntin3l8/mullion-session-manager/commit/6daa15a781278eaa37ee89b98efb0eeab9bd0c17))


### Bug Fixes

* **agent-rules:** agy reads project AGENTS.md natively, not GEMINI.md ([c390646](https://github.com/s3ntin3l8/mullion-session-manager/commit/c3906462738e36a06b64fa5b46f85301c459d265))
* clear prUrl and prNumber together in retryTask, repair the DB read ([#986](https://github.com/s3ntin3l8/mullion-session-manager/issues/986)) ([8b7f239](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b7f2396d5037c91597645b3dda07f0e91f39f03))
* client-side 429 backoff — Retry-After-aware breaker + root ErrorBoundary ([#970](https://github.com/s3ntin3l8/mullion-session-manager/issues/970)) ([9712542](https://github.com/s3ntin3l8/mullion-session-manager/commit/97125425d7bd98dd3e5ee9e9afd51ef3a463c10e))
* **tasks:** deny brainstorming skill for Task Master workers ([#966](https://github.com/s3ntin3l8/mullion-session-manager/issues/966)) ([f77a8a1](https://github.com/s3ntin3l8/mullion-session-manager/commit/f77a8a19b582df0ff1e5b67c3c1703113203097f))
* **tasks:** force-with-lease pushes, stop erasing sync errors, surface round-cap state ([#976](https://github.com/s3ntin3l8/mullion-session-manager/issues/976)) ([253b605](https://github.com/s3ntin3l8/mullion-session-manager/commit/253b605f2dfbb8c9db0cc6860be0a9c16143f1e6))
* **tasks:** structure the Task Master review body into Hermes-style sections ([#992](https://github.com/s3ntin3l8/mullion-session-manager/issues/992)) ([8b94655](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b94655ee6a6b1581c8e5f5f95b604dd4fd67ecf))
* **ui:** enlarge task detail drawer close icon to fill button box ([#962](https://github.com/s3ntin3l8/mullion-session-manager/issues/962)) ([c98402a](https://github.com/s3ntin3l8/mullion-session-manager/commit/c98402a25647a14568bef74df9a1ae050c0d314f))

## [0.3.6](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.5...v0.3.6) (2026-08-30)


### Features

* **cli:** add project tooling CLI, MCP tools, and control-socket ops ([#938](https://github.com/s3ntin3l8/mullion-session-manager/issues/938)) ([22c63af](https://github.com/s3ntin3l8/mullion-session-manager/commit/22c63afe853a6b3d5d70205d906e4bf7762967f7))
* **mcp:** expose the Mullion MCP server to codex ([#930](https://github.com/s3ntin3l8/mullion-session-manager/issues/930)) ([1ba8b32](https://github.com/s3ntin3l8/mullion-session-manager/commit/1ba8b3270219316bd20569ebd9205359d93e3a65))
* **mcp:** expose the Mullion MCP server to opencode ([#928](https://github.com/s3ntin3l8/mullion-session-manager/issues/928)) ([986cfe2](https://github.com/s3ntin3l8/mullion-session-manager/commit/986cfe24bbc848e69191a1ea2bc769906986a73c))
* **projects:** make injectAgentGuide/injectProjectBriefing per-project ([#934](https://github.com/s3ntin3l8/mullion-session-manager/issues/934)) ([9a5e2fc](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a5e2fc4ae2fedba869824692bfd2db9d675c02c))
* **skills:** discover subagents and slash commands in the Skills Manager ([#935](https://github.com/s3ntin3l8/mullion-session-manager/issues/935)) ([0e77229](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e77229e3239530a2d255120cda7e0fbc97923bd))


### Bug Fixes

* **codex:** inject --add-dir .git to reduce sandbox permission escalations ([#929](https://github.com/s3ntin3l8/mullion-session-manager/issues/929)) ([db628a5](https://github.com/s3ntin3l8/mullion-session-manager/commit/db628a5431b08edceb6e0fa53ecf1a44c31463b2))
* **hooks:** add diagnostic context to oversized-line warn log ([#907](https://github.com/s3ntin3l8/mullion-session-manager/issues/907)) ([#924](https://github.com/s3ntin3l8/mullion-session-manager/issues/924)) ([e5eea9f](https://github.com/s3ntin3l8/mullion-session-manager/commit/e5eea9fd71bca2b211826e583ac0d4f33cb233c5))
* **skills:** use correct global skill dir for agy (~/.gemini/config/skills) ([#932](https://github.com/s3ntin3l8/mullion-session-manager/issues/932)) ([04e9367](https://github.com/s3ntin3l8/mullion-session-manager/commit/04e9367736c0587a4c1b45f9b2da695b261d934a)), closes [#888](https://github.com/s3ntin3l8/mullion-session-manager/issues/888)
* **ui:** widen timeline kind-pill and notification panel for better readability ([#926](https://github.com/s3ntin3l8/mullion-session-manager/issues/926)) ([8272361](https://github.com/s3ntin3l8/mullion-session-manager/commit/8272361456b89ce3f0db1860c78c2954951aadf7))
* use X-Forwarded-Proto for pairing payload baseUrl behind TLS proxy ([#936](https://github.com/s3ntin3l8/mullion-session-manager/issues/936)) ([7af015b](https://github.com/s3ntin3l8/mullion-session-manager/commit/7af015b4354f5dd29ba6d9951f93d00dbd379a78))

## [0.3.5](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.4...v0.3.5) (2026-08-30)


### Features

* **ssh-agent:** add --json-events to helper run ([#917](https://github.com/s3ntin3l8/mullion-session-manager/issues/917)) ([4a5b060](https://github.com/s3ntin3l8/mullion-session-manager/commit/4a5b060ebe8d1b274512de48769b97a73e85a761))
* **ssh-agent:** enforce the sign-only filter on the laptop, not just the primary ([#915](https://github.com/s3ntin3l8/mullion-session-manager/issues/915)) ([b237041](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2370413550e08a5cf813d223ff8991d26cd0156))
* **ssh-agent:** minimal macOS .pkg installer ([#918](https://github.com/s3ntin3l8/mullion-session-manager/issues/918)) ([dfbd9d0](https://github.com/s3ntin3l8/mullion-session-manager/commit/dfbd9d08cbe38c760e88b56f5764e56a7ffd77f2))
* **ssh-agent:** ship the sign-only filter's conformance table as JSON ([#913](https://github.com/s3ntin3l8/mullion-session-manager/issues/913)) ([e3da641](https://github.com/s3ntin3l8/mullion-session-manager/commit/e3da641f2a07a6de266417d2eee3aea355c11a92))
* **ssh-agent:** support the helper SEA on macOS, not just Windows ([#916](https://github.com/s3ntin3l8/mullion-session-manager/issues/916)) ([1092f97](https://github.com/s3ntin3l8/mullion-session-manager/commit/1092f9798fe323df04bfb0b90fbeadb6aece9b33))


### Bug Fixes

* **test:** replace no-op app.ready() with cross-process readiness poll ([#922](https://github.com/s3ntin3l8/mullion-session-manager/issues/922)) ([d11e899](https://github.com/s3ntin3l8/mullion-session-manager/commit/d11e8994c88703d392ff60630bee11183ab0e441))

## [0.3.4](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.3...v0.3.4) (2026-08-29)


### Features

* **gate:** correlate concurrent permission gates per session ([#912](https://github.com/s3ntin3l8/mullion-session-manager/issues/912)) ([372d16e](https://github.com/s3ntin3l8/mullion-session-manager/commit/372d16e54a2b5990c848219db5eba50e6a538655))
* **ssh-agent:** add a per-user Windows installer for the helper ([#905](https://github.com/s3ntin3l8/mullion-session-manager/issues/905)) ([2851ea6](https://github.com/s3ntin3l8/mullion-session-manager/commit/2851ea60dcfa663f8eaa84964d8b34c04fe0d036))
* **ssh-agent:** build mullion-helper.exe as a Node SEA for Windows ([#900](https://github.com/s3ntin3l8/mullion-session-manager/issues/900)) ([a70a1b7](https://github.com/s3ntin3l8/mullion-session-manager/commit/a70a1b73a1d0826acebff1d0a8331bd601152a00))
* **ssh-agent:** renew bridge sessions automatically, no daily re-pair ([#898](https://github.com/s3ntin3l8/mullion-session-manager/issues/898)) ([f08547e](https://github.com/s3ntin3l8/mullion-session-manager/commit/f08547e8e985e0a81e12391e8113381349fcfe72))


### Bug Fixes

* **attention:** keep the review-gate badge while a gate is still waiting ([#910](https://github.com/s3ntin3l8/mullion-session-manager/issues/910)) ([07b529e](https://github.com/s3ntin3l8/mullion-session-manager/commit/07b529ecb6c9077b2ad1cee27577d9c00f4d0e14))
* **gate:** make a parked Codex permission gate legible and correctly lapsed ([#908](https://github.com/s3ntin3l8/mullion-session-manager/issues/908)) ([0a09a37](https://github.com/s3ntin3l8/mullion-session-manager/commit/0a09a37609df84deb1ed6b48bdb713ed423ce226))
* **ssh-agent:** remove the pairing credential on helper uninstall ([#911](https://github.com/s3ntin3l8/mullion-session-manager/issues/911)) ([722848c](https://github.com/s3ntin3l8/mullion-session-manager/commit/722848cff94e719a9297e8f4b1c26a4c096b2c96))

## [0.3.3](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.2...v0.3.3) (2026-08-29)


### Features

* **projects:** author a project's Mullion briefing from the UI ([#893](https://github.com/s3ntin3l8/mullion-session-manager/issues/893)) ([5820b37](https://github.com/s3ntin3l8/mullion-session-manager/commit/5820b375c0238b0d9da8b0a707c31e5b7f0e0b53))
* **projects:** scaffold Mullion integration as a pull request ([#896](https://github.com/s3ntin3l8/mullion-session-manager/issues/896)) ([58f5a9f](https://github.com/s3ntin3l8/mullion-session-manager/commit/58f5a9f6e153809d25c31e78242159fbb3aabb41))
* **sessions:** thread a per-session briefing override through the spawn path ([#892](https://github.com/s3ntin3l8/mullion-session-manager/issues/892)) ([6696d2a](https://github.com/s3ntin3l8/mullion-session-manager/commit/6696d2a0bb39b2b007fede7a0c5d3834c4e118f5))
* **skills:** install the Mullion tooling bundle for codex, opencode and agy ([#891](https://github.com/s3ntin3l8/mullion-session-manager/issues/891)) ([dd00b83](https://github.com/s3ntin3l8/mullion-session-manager/commit/dd00b83169c4e1750bb2008449c6c2612954d4c6))
* **skills:** per-project skills and reviewer subagent, no repo write ([#894](https://github.com/s3ntin3l8/mullion-session-manager/issues/894)) ([3091598](https://github.com/s3ntin3l8/mullion-session-manager/commit/3091598f970b0ed05df5a73b45ec21f7194829ca))
* **skills:** ship a Mullion tooling bundle into every Claude Code session ([#890](https://github.com/s3ntin3l8/mullion-session-manager/issues/890)) ([6efdf92](https://github.com/s3ntin3l8/mullion-session-manager/commit/6efdf925e71290f6582e77c32aad49f931b6b2e2))
* **ssh-agent:** add mullion helper install/uninstall for Windows ([#879](https://github.com/s3ntin3l8/mullion-session-manager/issues/879)) ([b2a4fa6](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2a4fa61005682d00046521c0ba9bfcd24745fa9))
* **ssh-agent:** primary-host bridge socket + safe bind-failure handling ([#877](https://github.com/s3ntin3l8/mullion-session-manager/issues/877)) ([06263e2](https://github.com/s3ntin3l8/mullion-session-manager/commit/06263e2611a7507458faadc3f2f71450563c1ed9))
* **ssh-agent:** warn when a materialized bridge socket is shadowed ([#875](https://github.com/s3ntin3l8/mullion-session-manager/issues/875)) ([6dda992](https://github.com/s3ntin3l8/mullion-session-manager/commit/6dda992217684ad508d472e2ec80fdb9bbd4103d))

## [0.3.2](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.1...v0.3.2) (2026-08-28)


### Features

* **dock:** add Docker Compose service and stack lifecycle actions ([#857](https://github.com/s3ntin3l8/mullion-session-manager/issues/857)) ([3d691bd](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d691bd30834fb39de750230f0c980e9b3f99cfe))
* **dock:** auto-attach Docker logs, id-based session matching, visible container-state label ([#858](https://github.com/s3ntin3l8/mullion-session-manager/issues/858)) ([cc1bd3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/cc1bd3a8874765ced2c1551394f2acc6d5795680))
* **ssh-agent:** add /ws/agent-bridge route with pairing/session handshake ([#860](https://github.com/s3ntin3l8/mullion-session-manager/issues/860)) ([f9e3262](https://github.com/s3ntin3l8/mullion-session-manager/commit/f9e3262a4500f651b0325240ae996b671640ffc6))
* **ssh-agent:** add agent-side /internal/ws/ssh-agent route, wrap bridge connections in MuxConnection ([#863](https://github.com/s3ntin3l8/mullion-session-manager/issues/863)) ([d2c9af9](https://github.com/s3ntin3l8/mullion-session-manager/commit/d2c9af942368a52f95abd22a8977e24ef8b07d74))
* **ssh-agent:** add bridge credential model (pairing + rotating session) ([#859](https://github.com/s3ntin3l8/mullion-session-manager/issues/859)) ([df0993a](https://github.com/s3ntin3l8/mullion-session-manager/commit/df0993a9494dee004d4d613eebe3953108a5fd30))
* **ssh-agent:** add credit-based WS channel multiplexer ([#853](https://github.com/s3ntin3l8/mullion-session-manager/issues/853)) ([86b7205](https://github.com/s3ntin3l8/mullion-session-manager/commit/86b72056949ac7e3d7a1fdfd0645b8276c53570e))
* **ssh-agent:** add filtered channel relay and agent-side socket materialization ([#862](https://github.com/s3ntin3l8/mullion-session-manager/issues/862)) ([7da5550](https://github.com/s3ntin3l8/mullion-session-manager/commit/7da5550d76116bb6a19e5e515e3f48a803b797a6))
* **ssh-agent:** add GET/DELETE /api/bridges (list + revoke) ([#868](https://github.com/s3ntin3l8/mullion-session-manager/issues/868)) ([caf6daf](https://github.com/s3ntin3l8/mullion-session-manager/commit/caf6dafc8bff4012ca3749ec204f13031af8be5c))
* **ssh-agent:** add mullion helper CLI — pair + run ([#866](https://github.com/s3ntin3l8/mullion-session-manager/issues/866)) ([771f314](https://github.com/s3ntin3l8/mullion-session-manager/commit/771f31425eba5e5c9fb79b93afb25c035c75a78f))
* **ssh-agent:** add mullion helper install/uninstall (macOS + Linux) ([#872](https://github.com/s3ntin3l8/mullion-session-manager/issues/872)) ([905966f](https://github.com/s3ntin3l8/mullion-session-manager/commit/905966f48fbd95cef91dee70ea99de84ce126f3a))
* **ssh-agent:** add primary-side subscriber fanning out agent&lt;-&gt;bridge channels ([#864](https://github.com/s3ntin3l8/mullion-session-manager/issues/864)) ([d0456a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/d0456a327a266c8c322033984a4a8c1145a41e3b))
* **ssh-agent:** add sign-only protocol filter for the agent bridge ([#856](https://github.com/s3ntin3l8/mullion-session-manager/issues/856)) ([51f810e](https://github.com/s3ntin3l8/mullion-session-manager/commit/51f810eec712fecc1adec5e9ad11f9e2140f432d))
* **ssh-agent:** frontend pairing UI + host status source label ([#869](https://github.com/s3ntin3l8/mullion-session-manager/issues/869)) ([b504a7c](https://github.com/s3ntin3l8/mullion-session-manager/commit/b504a7ccd399d3d8544e012ac0100cb1d58bf453))
* **ssh-agent:** resolve SSH_AUTH_SOCK precedence for bridge sessions ([#865](https://github.com/s3ntin3l8/mullion-session-manager/issues/865)) ([3d8afeb](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d8afebe333d84dff2616c46a9e6861cf7305daf))
* **ssh-agent:** tag sshAuthSock's resolved source (configured/ambient/bridge/none) ([#867](https://github.com/s3ntin3l8/mullion-session-manager/issues/867)) ([fedbdf4](https://github.com/s3ntin3l8/mullion-session-manager/commit/fedbdf43b2a0acfc7a120e9b61d643f4653ec8a6))


### Bug Fixes

* **dock:** reconstruct docker compose's own -f/--env-file context ([#854](https://github.com/s3ntin3l8/mullion-session-manager/issues/854)) ([a1d31b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/a1d31b9fc32595ff38f4d3fea6eacf687ac65a18))
* **hooks:** stop dev worktrees from dangling agy/Codex's host-global hook path ([#861](https://github.com/s3ntin3l8/mullion-session-manager/issues/861)) ([6203b0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/6203b0e8f48577a84ecf50fd49f746519e68495f))

## [0.3.1](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.3.0...v0.3.1) (2026-08-27)


### Bug Fixes

* **hooks:** distinguish a lapsed permission gate from a denied one ([#849](https://github.com/s3ntin3l8/mullion-session-manager/issues/849)) ([f5b25fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/f5b25fb94059a51a082d21d5d2db61ef38259c32))
* **hooks:** parse Codex apply_patch payloads as they actually arrive ([#851](https://github.com/s3ntin3l8/mullion-session-manager/issues/851)) ([3bf9837](https://github.com/s3ntin3l8/mullion-session-manager/commit/3bf9837f6f115c180d314e1ee8e5462e9a8b3488))

## [0.3.0](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.50...v0.3.0) (2026-08-27)


### ⚠ BREAKING CHANGES

* **hooks:** replace Bash review gate with PermissionRequest-based approval ([#839](https://github.com/s3ntin3l8/mullion-session-manager/issues/839))

### Features

* **hooks:** compaction and subagent events for Codex ([c6a0f56](https://github.com/s3ntin3l8/mullion-session-manager/commit/c6a0f56c81b09e8ab1bc73a91df66eb68fabf113))
* **hooks:** permission approval for Codex via PermissionRequest ([2a14184](https://github.com/s3ntin3l8/mullion-session-manager/commit/2a141849829177a93ec8fb600171ced6018a3980))
* **hooks:** replace Bash review gate with PermissionRequest-based approval ([#839](https://github.com/s3ntin3l8/mullion-session-manager/issues/839)) ([4d933f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/4d933f44cbb338915e49a1ff15bf056bfdecc52d))

## [0.2.50](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.49...v0.2.50) (2026-08-27)


### Bug Fixes

* **tasks:** strip a GitHub App viewer login's [bot] suffix before comparing identities ([#837](https://github.com/s3ntin3l8/mullion-session-manager/issues/837)) ([e6f3a85](https://github.com/s3ntin3l8/mullion-session-manager/commit/e6f3a855e8ba66358900f38da6a483c981dcc478))

## [0.2.49](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.48...v0.2.49) (2026-08-27)


### Features

* **tasks:** resolve Mullion's own review threads on a clean verdict ([#834](https://github.com/s3ntin3l8/mullion-session-manager/issues/834)) ([087a5dd](https://github.com/s3ntin3l8/mullion-session-manager/commit/087a5ddb53d6771e72a02d51df60b11493954025))


### Bug Fixes

* **tasks:** stop re-ingesting the reviewer App's own comments as PR feedback ([#833](https://github.com/s3ntin3l8/mullion-session-manager/issues/833)) ([04dc6f1](https://github.com/s3ntin3l8/mullion-session-manager/commit/04dc6f1f18cd3c3c7e0b001cc9420fa1d7875b8a))

## [0.2.48](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.47...v0.2.48) (2026-08-27)


### Features

* **hosts:** surface SSH agent socket presence in host config ([#828](https://github.com/s3ntin3l8/mullion-session-manager/issues/828)) ([0ff60d0](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ff60d0825348f849f3ac50f837721f87d388911))

## [0.2.47](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.46...v0.2.47) (2026-08-26)


### Features

* **github:** add a second reviewer App credential (issue [#737](https://github.com/s3ntin3l8/mullion-session-manager/issues/737), part 1/2) ([#826](https://github.com/s3ntin3l8/mullion-session-manager/issues/826)) ([0da7e9e](https://github.com/s3ntin3l8/mullion-session-manager/commit/0da7e9ef9b85d14fd09c53ad4af1e91d2e1df4be))
* **tasks:** gate merge on the review agent's verdict via a reviewer App ([#737](https://github.com/s3ntin3l8/mullion-session-manager/issues/737)) ([#827](https://github.com/s3ntin3l8/mullion-session-manager/issues/827)) ([6f2e404](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f2e4041d8210fdfcb7ce3ea97c3a5a12a48ac2d))


### Bug Fixes

* apply DockControl.env at session launch (issue [#822](https://github.com/s3ntin3l8/mullion-session-manager/issues/822)) ([#824](https://github.com/s3ntin3l8/mullion-session-manager/issues/824)) ([82530e8](https://github.com/s3ntin3l8/mullion-session-manager/commit/82530e860b33ede68d999d19d81198dcb721f907))

## [0.2.46](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.45...v0.2.46) (2026-08-26)


### Features

* **github:** add release-please detection, run, and merge to the GitHub panel ([#816](https://github.com/s3ntin3l8/mullion-session-manager/issues/816)) ([dbe5887](https://github.com/s3ntin3l8/mullion-session-manager/commit/dbe5887c32df104beb2b56bc655dc0e63986a4cb))
* inject SSH_AUTH_SOCK into sessions from MULLION_SSH_AUTH_SOCK ([#819](https://github.com/s3ntin3l8/mullion-session-manager/issues/819)) ([be25691](https://github.com/s3ntin3l8/mullion-session-manager/commit/be25691eca9faea0c5d2dd35a8492da97a93bbc3))
* **tasks:** autorelease after tasks land — the automatic half of [#744](https://github.com/s3ntin3l8/mullion-session-manager/issues/744) ([#818](https://github.com/s3ntin3l8/mullion-session-manager/issues/818)) ([c407207](https://github.com/s3ntin3l8/mullion-session-manager/commit/c4072073547f199f691e24fad800cedbb827e105))

## [0.2.45](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.44...v0.2.45) (2026-08-23)


### Features

* add autoTagRelease per-project setting ([#744](https://github.com/s3ntin3l8/mullion-session-manager/issues/744) foundation) ([#812](https://github.com/s3ntin3l8/mullion-session-manager/issues/812)) ([592f4f6](https://github.com/s3ntin3l8/mullion-session-manager/commit/592f4f607eacc8930e6cc59ed5883cae9d119a99))
* per-session mute / do-not-disturb for notifications ([#719](https://github.com/s3ntin3l8/mullion-session-manager/issues/719)) ([#806](https://github.com/s3ntin3l8/mullion-session-manager/issues/806)) ([538b069](https://github.com/s3ntin3l8/mullion-session-manager/commit/538b069670baa7bea37d7b7569c259fa70eb91ce))


### Bug Fixes

* collapse sidebar and prevent keyboard popup on mobile workspace switch ([#810](https://github.com/s3ntin3l8/mullion-session-manager/issues/810)) ([8cd8112](https://github.com/s3ntin3l8/mullion-session-manager/commit/8cd8112d91b10808d771da9acf4486fa177c6bd2))
* detect AGENTS.override.md silently shadowing the tier-1 briefing region ([#808](https://github.com/s3ntin3l8/mullion-session-manager/issues/808)) ([93c599c](https://github.com/s3ntin3l8/mullion-session-manager/commit/93c599cc7ab6d85a68760718d7851bb9bef90453))
* fix mobile tab horizontal scrolling and terminal prompt wrapping ([#809](https://github.com/s3ntin3l8/mullion-session-manager/issues/809)) ([38d25d9](https://github.com/s3ntin3l8/mullion-session-manager/commit/38d25d9379bfa3eb2642c1792f24ee881445086a))
* make command palette project dropdown functional on touch and mobile ([#811](https://github.com/s3ntin3l8/mullion-session-manager/issues/811)) ([43902cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/43902cc76821d667616601afe67fb22c97bca4f0))
* prevent terminal launch from the Task view (issue [#730](https://github.com/s3ntin3l8/mullion-session-manager/issues/730)) ([#804](https://github.com/s3ntin3l8/mullion-session-manager/issues/804)) ([962fc3a](https://github.com/s3ntin3l8/mullion-session-manager/commit/962fc3a7ea57690257dc87283ee011eab4198327))

## [0.2.44](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.43...v0.2.44) (2026-08-21)


### Features

* **git:** add fast-forward git pull action to GitPanel and SourceControlSection ([#802](https://github.com/s3ntin3l8/mullion-session-manager/issues/802)) ([270994e](https://github.com/s3ntin3l8/mullion-session-manager/commit/270994e695045d500560bd32a9b82fa3331bfd8d))

## [0.2.43](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.42...v0.2.43) (2026-08-21)


### Features

* bulk-clear done tasks, optionally deleting merged branches ([#798](https://github.com/s3ntin3l8/mullion-session-manager/issues/798)) ([168b2b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/168b2b5e8ed11b7d0103d57a6a8b86eaecb76ba5))

## [0.2.42](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.41...v0.2.42) (2026-08-21)


### Features

* float the sidebar over content on phone and tablet ([#793](https://github.com/s3ntin3l8/mullion-session-manager/issues/793)) ([36f1931](https://github.com/s3ntin3l8/mullion-session-manager/commit/36f19311825ec93780efab1e17396ed691657913))
* **tasks:** let done tasks be deleted and hidden ([#795](https://github.com/s3ntin3l8/mullion-session-manager/issues/795)) ([c0fef12](https://github.com/s3ntin3l8/mullion-session-manager/commit/c0fef12e5261a47d49e21cf03c6ae2dc8581ee82))
* **tasks:** re-sync an open PR's title when a later round changes it ([#794](https://github.com/s3ntin3l8/mullion-session-manager/issues/794)) ([89520c5](https://github.com/s3ntin3l8/mullion-session-manager/commit/89520c54b36cad9bbd27a1562ce5eb1d6a666059))


### Bug Fixes

* make touch scrolling work in alt-screen and mouse-tracking TUIs ([#789](https://github.com/s3ntin3l8/mullion-session-manager/issues/789)) ([44f5fc8](https://github.com/s3ntin3l8/mullion-session-manager/commit/44f5fc877a150cb95a938fe45d70fe8e4cc1b12a))
* shrink the app shell around the keyboard on tablet too ([#792](https://github.com/s3ntin3l8/mullion-session-manager/issues/792)) ([d7cfa2a](https://github.com/s3ntin3l8/mullion-session-manager/commit/d7cfa2a50535415b444d4e60c54b6a6af0b78491))
* skip the WebGL terminal renderer on coarse-pointer devices ([#797](https://github.com/s3ntin3l8/mullion-session-manager/issues/797)) ([aecd1eb](https://github.com/s3ntin3l8/mullion-session-manager/commit/aecd1ebd36face4d863f59166663472b63f22277))
* stop the touch launcher forcing the keyboard open, and let the key bar scroll ([#790](https://github.com/s3ntin3l8/mullion-session-manager/issues/790)) ([2e64c8f](https://github.com/s3ntin3l8/mullion-session-manager/commit/2e64c8f540f3117f3040d289d99d90f9b8c90121))
* stop tier transitions from permanently skewing dockview pane sizes ([#787](https://github.com/s3ntin3l8/mullion-session-manager/issues/787)) ([fd719f9](https://github.com/s3ntin3l8/mullion-session-manager/commit/fd719f9dfc309ae137582985f20d66e949b69887))
* **tasks:** align task detail drawer header height with board toolbar ([#739](https://github.com/s3ntin3l8/mullion-session-manager/issues/739)) ([#799](https://github.com/s3ntin3l8/mullion-session-manager/issues/799)) ([cd40f1f](https://github.com/s3ntin3l8/mullion-session-manager/commit/cd40f1f3d091de30ba7694c819a816e592aaf4e8))
* **tasks:** kill task sessions when a linked issue is closed directly ([#786](https://github.com/s3ntin3l8/mullion-session-manager/issues/786)) ([b5739b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5739b51f0b069d1493a29109b3e30cff04ee35c))
* **tasks:** resolve agent-file paths against the owning host ([#791](https://github.com/s3ntin3l8/mullion-session-manager/issues/791)) ([09a6b81](https://github.com/s3ntin3l8/mullion-session-manager/commit/09a6b81f2ace3e38cb7692bb008ccf6bf645c099)), closes [#778](https://github.com/s3ntin3l8/mullion-session-manager/issues/778)
* **tasks:** scale detail drawer close icon to fill button box on desktop ([#740](https://github.com/s3ntin3l8/mullion-session-manager/issues/740)) ([#800](https://github.com/s3ntin3l8/mullion-session-manager/issues/800)) ([23b7c11](https://github.com/s3ntin3l8/mullion-session-manager/commit/23b7c1197612acc73027e49964596f26d8e8e589))
* **ui:** prevent edit project modal cutoff and enable body scrolling ([#796](https://github.com/s3ntin3l8/mullion-session-manager/issues/796)) ([e11d9e6](https://github.com/s3ntin3l8/mullion-session-manager/commit/e11d9e67a7d1709504c2f2ee0cc53568efb11446))

## [0.2.41](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.40...v0.2.41) (2026-08-21)


### Features

* distinguish task sessions and hide them from the sidebar by default ([#785](https://github.com/s3ntin3l8/mullion-session-manager/issues/785)) ([9a7590c](https://github.com/s3ntin3l8/mullion-session-manager/commit/9a7590c53f46ac712875ffc9aeb37b21ceacd5ad))
* **tasks:** allow more than one automatic review-fix round ([#774](https://github.com/s3ntin3l8/mullion-session-manager/issues/774)) ([e760346](https://github.com/s3ntin3l8/mullion-session-manager/commit/e76034612877739a1094c249aa8cb0f0715d0e26))
* **tasks:** auto-rebase a task branch that conflicts with its base ([#783](https://github.com/s3ntin3l8/mullion-session-manager/issues/783)) ([f8529d9](https://github.com/s3ntin3l8/mullion-session-manager/commit/f8529d9952a2fd5bcb3ed7a0ed28f01566ef1421))
* **tasks:** ingest GitHub PR review comments ([#757](https://github.com/s3ntin3l8/mullion-session-manager/issues/757)) ([#784](https://github.com/s3ntin3l8/mullion-session-manager/issues/784)) ([b5753bb](https://github.com/s3ntin3l8/mullion-session-manager/commit/b5753bba9a05de74eb1102bc2086ffe5187c71a5))
* **tasks:** ingest review findings for remote-hosted tasks ([#779](https://github.com/s3ntin3l8/mullion-session-manager/issues/779)) ([ae511c0](https://github.com/s3ntin3l8/mullion-session-manager/commit/ae511c002c01c009a928f0490f056b5a935b4b60))
* **tasks:** return red CI to the worker ([#755](https://github.com/s3ntin3l8/mullion-session-manager/issues/755)) ([#780](https://github.com/s3ntin3l8/mullion-session-manager/issues/780)) ([97ee8f1](https://github.com/s3ntin3l8/mullion-session-manager/commit/97ee8f1ee0036bf696b3d71e816c76e9acd69d02))


### Bug Fixes

* **tasks:** handle GitHub rate limiting (429 / Retry-After) ([#777](https://github.com/s3ntin3l8/mullion-session-manager/issues/777)) ([11e5056](https://github.com/s3ntin3l8/mullion-session-manager/commit/11e5056ca66f9849d4213295cba8e8b85af2c7b9))
* **tasks:** terminate superseded and completed task sessions ([#773](https://github.com/s3ntin3l8/mullion-session-manager/issues/773)) ([026d8a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/026d8a20c8c71acc4bb3f9e9910ce49a60a66745))

## [0.2.40](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.39...v0.2.40) (2026-08-21)


### Features

* **tasks:** add Task Master-specific global default agent and review agent settings ([#766](https://github.com/s3ntin3l8/mullion-session-manager/issues/766)) ([c85d8df](https://github.com/s3ntin3l8/mullion-session-manager/commit/c85d8df85f807ede114328b4911f24a6c00ff927))
* **tasks:** auto-approve a task with a clean review and green CI ([#768](https://github.com/s3ntin3l8/mullion-session-manager/issues/768)) ([485d3f3](https://github.com/s3ntin3l8/mullion-session-manager/commit/485d3f37175904283f2f953e178cdc0ed0f689b9))
* **tasks:** merge an approved task's PR automatically ([#763](https://github.com/s3ntin3l8/mullion-session-manager/issues/763)) ([1edd684](https://github.com/s3ntin3l8/mullion-session-manager/commit/1edd6843a32790376216065c81970a66b61b2a99))
* **tasks:** queue manual claims instead of rejecting them at capacity ([#770](https://github.com/s3ntin3l8/mullion-session-manager/issues/770)) ([81b6247](https://github.com/s3ntin3l8/mullion-session-manager/commit/81b62477ff80bbb852863f296e265bb5c5ea948c))
* **tasks:** surface merge and auto-approve controls in the UI ([#769](https://github.com/s3ntin3l8/mullion-session-manager/issues/769)) ([a869922](https://github.com/s3ntin3l8/mullion-session-manager/commit/a8699223448376a38dea3952f0fdf0fc715f813e))


### Bug Fixes

* stop the workspace-autosave rate-limit-storm from terminal title churn ([#771](https://github.com/s3ntin3l8/mullion-session-manager/issues/771)) ([e84de95](https://github.com/s3ntin3l8/mullion-session-manager/commit/e84de95812a17a215fd8d84eb8da14e848a9b80c))
* **tasks:** make the concurrency-cap 429 self-describing ([#765](https://github.com/s3ntin3l8/mullion-session-manager/issues/765)) ([2676338](https://github.com/s3ntin3l8/mullion-session-manager/commit/267633871feb61fdf35e3ecdabe6eea2f4acee66))

## [0.2.39](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.38...v0.2.39) (2026-08-20)


### Bug Fixes

* failed GitHub-linked task can't be removed once its mullion-task label is lost ([#743](https://github.com/s3ntin3l8/mullion-session-manager/issues/743)) ([ef6be18](https://github.com/s3ntin3l8/mullion-session-manager/commit/ef6be18b1a7918b69957c793fde13e3f34588ee6))

## [0.2.38](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.37...v0.2.38) (2026-08-20)


### Bug Fixes

* **hooks:** agy's outstanding background work must not read as "finished" ([#753](https://github.com/s3ntin3l8/mullion-session-manager/issues/753)) ([484408a](https://github.com/s3ntin3l8/mullion-session-manager/commit/484408a50f7aa1a8d37b2ca2b099d6ee368bacb3))
* **hooks:** one unreadable agy config file must not disable its whole managed install ([#749](https://github.com/s3ntin3l8/mullion-session-manager/issues/749)) ([7b896ea](https://github.com/s3ntin3l8/mullion-session-manager/commit/7b896ead7e856c6f0c897f84bea35f8390530695))
* **tasks:** make an inconclusive review recoverable, not a permanent dead end ([#754](https://github.com/s3ntin3l8/mullion-session-manager/issues/754)) ([811e024](https://github.com/s3ntin3l8/mullion-session-manager/commit/811e02468ada7cc2b7551f18372cb4037fcc8acc))
* **tasks:** pin agy's execution mode so an unattended agent can write files ([#752](https://github.com/s3ntin3l8/mullion-session-manager/issues/752)) ([98cd0f7](https://github.com/s3ntin3l8/mullion-session-manager/commit/98cd0f75284ad7d2d3a6ce988bad0b52235b6685))

## [0.2.37](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.36...v0.2.37) (2026-08-20)


### Bug Fixes

* **tasks:** resurrect a relabeled task that auto-failed for losing its tracking label ([#748](https://github.com/s3ntin3l8/mullion-session-manager/issues/748)) ([009f1ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/009f1ae79a29cea9ac7dfe7b2abda44713f296e2))

## [0.2.36](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.35...v0.2.36) (2026-08-20)


### Features

* **tasks:** give the review agent an explicit verdict contract ([#733](https://github.com/s3ntin3l8/mullion-session-manager/issues/733)) ([6e5b82c](https://github.com/s3ntin3l8/mullion-session-manager/commit/6e5b82c2774b98e8ec03b4bee220205b098e1191))
* **tasks:** hold the review agent until CI reports on the PR head ([#742](https://github.com/s3ntin3l8/mullion-session-manager/issues/742)) ([bdb9137](https://github.com/s3ntin3l8/mullion-session-manager/commit/bdb9137c3059fcf11415ede2a41abd49101d11b9))
* **tasks:** post the review agent's findings as a real PR review ([#738](https://github.com/s3ntin3l8/mullion-session-manager/issues/738)) ([da47e4e](https://github.com/s3ntin3l8/mullion-session-manager/commit/da47e4e8a16f2a507712918d9cc37915dc898923))


### Bug Fixes

* paint the pane-header attention ring above the opaque tabs ([#732](https://github.com/s3ntin3l8/mullion-session-manager/issues/732)) ([86ac24b](https://github.com/s3ntin3l8/mullion-session-manager/commit/86ac24bbe72cb28a94d5ebe822c19eeaf66f8eaf))
* target the PTY's constant floor, not the echoed geometry, in the narrow-pane font fit ([0ca132e](https://github.com/s3ntin3l8/mullion-session-manager/commit/0ca132ee95a5223781bcf8fff9ab921db635c1ba))
* **tasks:** tell the worker to run the repo's verification gate ([#731](https://github.com/s3ntin3l8/mullion-session-manager/issues/731)) ([bf0441e](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf0441e010ff64481f0a494971957801dfcccf5c))

## [0.2.35](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.34...v0.2.35) (2026-08-19)


### Features

* add a review sub-agent and invariants skill for Claude Code sessions ([#714](https://github.com/s3ntin3l8/mullion-session-manager/issues/714)) ([87de68c](https://github.com/s3ntin3l8/mullion-session-manager/commit/87de68c8a410f27058e6559696674e1d9f2e92ab))
* add AGENTS.md/GEMINI.md briefing so agents don't need a repeated preamble ([#711](https://github.com/s3ntin3l8/mullion-session-manager/issues/711)) ([5659e79](https://github.com/s3ntin3l8/mullion-session-manager/commit/5659e79279aaa9888d463f830289c401bf43bdc8))
* carry a project's own briefing and the agent guide's excerpt into session context ([#713](https://github.com/s3ntin3l8/mullion-session-manager/issues/713)) ([36b7160](https://github.com/s3ntin3l8/mullion-session-manager/commit/36b716011e22f22779a126ab7df98c1e6d2401e5))
* enforce and automate the repo's own worktree/branch/review workflow ([#712](https://github.com/s3ntin3l8/mullion-session-manager/issues/712)) ([bbdc248](https://github.com/s3ntin3l8/mullion-session-manager/commit/bbdc2487e3beb558b0fe1732edd215338a8148ad))
* **tasks:** allow manual selection of implementation and review agent per task ([#721](https://github.com/s3ntin3l8/mullion-session-manager/issues/721)) ([5eb9879](https://github.com/s3ntin3l8/mullion-session-manager/commit/5eb9879f3f8de3e21678e8d0a9b5560afdd63281))


### Bug Fixes

* fit the terminal font to a narrow pane instead of clipping the grid ([#724](https://github.com/s3ntin3l8/mullion-session-manager/issues/724)) ([7a20fc4](https://github.com/s3ntin3l8/mullion-session-manager/commit/7a20fc4dcd52998eea313251d341901173bb9b4c))
* harden mobile/desktop breakpoint transitions against floating-panel crashes ([#727](https://github.com/s3ntin3l8/mullion-session-manager/issues/727)) ([0187499](https://github.com/s3ntin3l8/mullion-session-manager/commit/0187499f9daf005be7043a1864fc6d9cfcc2d806))
* make the dockview tab strip pannable by touch ([#723](https://github.com/s3ntin3l8/mullion-session-manager/issues/723)) ([151c178](https://github.com/s3ntin3l8/mullion-session-manager/commit/151c17835f6be9e10c3c8266880fe0c3ced60964))
* reduce notification noise with a settle window and improve at-a-glance scannability ([#717](https://github.com/s3ntin3l8/mullion-session-manager/issues/717)) ([f1e3825](https://github.com/s3ntin3l8/mullion-session-manager/commit/f1e38253ff5c32eec081b3f40d22fc5f5f7ba8e2))
* **tasks:** gate the -&gt; reviewing transition on real commits and a fresh finish signal ([#726](https://github.com/s3ntin3l8/mullion-session-manager/issues/726)) ([dd3b26c](https://github.com/s3ntin3l8/mullion-session-manager/commit/dd3b26c8beba37b9e5a3691eb7cf4ae1ecfb32b6))
* **tasks:** unblock promotion push and retry a stranded draft PR ([#725](https://github.com/s3ntin3l8/mullion-session-manager/issues/725)) ([80a6bcb](https://github.com/s3ntin3l8/mullion-session-manager/commit/80a6bcbd0bd418ef5bb090ffc2fba9fa6f1cc4b1))

## [0.2.34](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.33...v0.2.34) (2026-08-19)


### Bug Fixes

* keep a small pane's terminal grid in sync with the clamped PTY size ([#708](https://github.com/s3ntin3l8/mullion-session-manager/issues/708)) ([d52362e](https://github.com/s3ntin3l8/mullion-session-manager/commit/d52362e3ae52a0e6c85f529654ca558763b1edc3))
* make the attention cue span the pane header and stop tab chrome overflowing ([#709](https://github.com/s3ntin3l8/mullion-session-manager/issues/709)) ([b944a3c](https://github.com/s3ntin3l8/mullion-session-manager/commit/b944a3c084ec8cb7eff351c3b7a8b5f9c141ac93))

## [0.2.33](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.32...v0.2.33) (2026-08-18)


### Bug Fixes

* add a newline key to the mobile terminal key bar ([#703](https://github.com/s3ntin3l8/mullion-session-manager/issues/703)) ([3d7de54](https://github.com/s3ntin3l8/mullion-session-manager/commit/3d7de548424291c08992b1bd9a0de883996cfd00))
* make the new-session palette usable with the keyboard open on mobile ([#705](https://github.com/s3ntin3l8/mullion-session-manager/issues/705)) ([e2ab24d](https://github.com/s3ntin3l8/mullion-session-manager/commit/e2ab24d4cdd7fd6dd567b4d196b4e1987b4caba4))
* make the terminal scrollable by touch on mobile ([#704](https://github.com/s3ntin3l8/mullion-session-manager/issues/704)) ([15ddac7](https://github.com/s3ntin3l8/mullion-session-manager/commit/15ddac72f7d4e48e6895e663d40d64815482d398))

## [0.2.32](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.31...v0.2.32) (2026-08-17)


### Features

* display task hierarchy (sub-issues) on the Tasks board ([#702](https://github.com/s3ntin3l8/mullion-session-manager/issues/702)) ([65c0b3d](https://github.com/s3ntin3l8/mullion-session-manager/commit/65c0b3dba33b76dbdf9aa62e9dc033558f01d5c6))


### Bug Fixes

* resolve stuck dependency badges, highlight blockers, fix Tasks nav trap ([#699](https://github.com/s3ntin3l8/mullion-session-manager/issues/699)) ([c8dc97d](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8dc97d8556b28127dfb6daa25129f1620a23a9c))

## [0.2.31](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.30...v0.2.31) (2026-08-16)


### Features

* carry full opencode conversation history into a promoted worktree session ([#696](https://github.com/s3ntin3l8/mullion-session-manager/issues/696)) ([ada9812](https://github.com/s3ntin3l8/mullion-session-manager/commit/ada98128d25b7d6725cb73484f7c9f52fda1cb38))


### Bug Fixes

* default promote/launcher base-ref pickers to origin/&lt;default&gt;, not the current branch ([#695](https://github.com/s3ntin3l8/mullion-session-manager/issues/695)) ([ca545fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/ca545fb018c9a7490d9b5dc6c7a72ca1b4169b8b))

## [0.2.30](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.29...v0.2.30) (2026-08-16)


### Bug Fixes

* anchor promote's worktree creation at the project root, not the source session's cwd ([#693](https://github.com/s3ntin3l8/mullion-session-manager/issues/693)) ([37dd0c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/37dd0c1a79f42fde4137573190bdbce57d59ad88))

## [0.2.29](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.28...v0.2.29) (2026-08-15)


### Bug Fixes

* contain projects.test.ts's SocketAlreadyListeningError cascade ([#690](https://github.com/s3ntin3l8/mullion-session-manager/issues/690)) ([bdaaf20](https://github.com/s3ntin3l8/mullion-session-manager/commit/bdaaf203a13fe280fda30e4f9a2f2d07610c387f))
* defer TerminalPane's initial connect until the first post-layout measurement ([#689](https://github.com/s3ntin3l8/mullion-session-manager/issues/689)) ([2a3ce8f](https://github.com/s3ntin3l8/mullion-session-manager/commit/2a3ce8f70d0ec71068bf1c0ebfb6853c37deefd4))
* floor terminal geometry so a garbage-tiny resize can't kill a session ([#686](https://github.com/s3ntin3l8/mullion-session-manager/issues/686)) ([875dc26](https://github.com/s3ntin3l8/mullion-session-manager/commit/875dc26d08adc97ca13c6e436f4de73234227b30))
* submit promote's seed as opencode's first turn instead of silent context ([#688](https://github.com/s3ntin3l8/mullion-session-manager/issues/688)) ([fcb946c](https://github.com/s3ntin3l8/mullion-session-manager/commit/fcb946ced7de4e678ad3856f4dbdbf7612865fa6))

## [0.2.28](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.27...v0.2.28) (2026-08-14)


### Features

* dependency-aware task claiming ([#669](https://github.com/s3ntin3l8/mullion-session-manager/issues/669)) ([fa0db68](https://github.com/s3ntin3l8/mullion-session-manager/commit/fa0db6843623afe94d4ec858e0c8cf6a669ab565))
* fix kanban board layout bugs, add a project filter, and make Tasks a top-level destination ([#668](https://github.com/s3ntin3l8/mullion-session-manager/issues/668)) ([076524e](https://github.com/s3ntin3l8/mullion-session-manager/commit/076524e459e57d54138cf3a6d0d7a18215f6df59))
* refresh session status from the /ws/events push instead of only the 4s poll ([#682](https://github.com/s3ntin3l8/mullion-session-manager/issues/682)) ([4eb06ba](https://github.com/s3ntin3l8/mullion-session-manager/commit/4eb06bae158c5453c7fb0972d939f383b90ced66)), closes [#673](https://github.com/s3ntin3l8/mullion-session-manager/issues/673)
* surface blocked tasks on the board and push dependency updates ([#670](https://github.com/s3ntin3l8/mullion-session-manager/issues/670)) ([190e8df](https://github.com/s3ntin3l8/mullion-session-manager/commit/190e8df092b119e90ccc57e807d83e9a04f21afa))


### Bug Fixes

* createWorktree returns discriminated errors instead of bare null ([#683](https://github.com/s3ntin3l8/mullion-session-manager/issues/683)) ([ee57521](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee5752142a3dc8e8ad36dd4187b6f7de61775bad))
* promote-to-worktree base ref, replacement handoff, and 429 storm ([#680](https://github.com/s3ntin3l8/mullion-session-manager/issues/680)) ([2b18b50](https://github.com/s3ntin3l8/mullion-session-manager/commit/2b18b5045490685bcd91566351522096b0fae84a))
* promote's seed prompt race and opencode delivery channel ([#678](https://github.com/s3ntin3l8/mullion-session-manager/issues/678)) ([#684](https://github.com/s3ntin3l8/mullion-session-manager/issues/684)) ([a28b754](https://github.com/s3ntin3l8/mullion-session-manager/commit/a28b7541515a27653efbc6c9879a757fdcab741e))
* recover from forward-auth session expiry instead of a stuck banner ([#672](https://github.com/s3ntin3l8/mullion-session-manager/issues/672)) ([fbc75ae](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbc75ae4e90fff0c961b74041d96fab6a9662a94))
* stop needs_input from sticking on a working Claude Code session, and mislabelled plan/question dialogs ([#675](https://github.com/s3ntin3l8/mullion-session-manager/issues/675)) ([2f32beb](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f32bebab442a4bdf61b90a329eb99875facf2f8))
* surface remote promote-resolve failures as warnings, not a bare 500 ([#685](https://github.com/s3ntin3l8/mullion-session-manager/issues/685)) ([ede5eaa](https://github.com/s3ntin3l8/mullion-session-manager/commit/ede5eaaa4c81b8b99cf9477fa9f55b37ac8308b7))
* use the live idle threshold for web-push status gating ([#681](https://github.com/s3ntin3l8/mullion-session-manager/issues/681)) ([2d09370](https://github.com/s3ntin3l8/mullion-session-manager/commit/2d093707b336f81c7f76c49aee7a86d824c85b32)), closes [#674](https://github.com/s3ntin3l8/mullion-session-manager/issues/674)

## [0.2.27](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.26...v0.2.27) (2026-08-13)


### Features

* 7.8: agent auto-update ([#652](https://github.com/s3ntin3l8/mullion-session-manager/issues/652)) ([4d507f8](https://github.com/s3ntin3l8/mullion-session-manager/commit/4d507f8f1169a697b5fa7aaa807b0aeb9f23b53a))
* add a mobile terminal key bar for Esc/Tab/Shift+Tab/Ctrl+C ([#616](https://github.com/s3ntin3l8/mullion-session-manager/issues/616)) ([9c0e3cc](https://github.com/s3ntin3l8/mullion-session-manager/commit/9c0e3ccbf9701b81f408c077ba844369ff99ad1c))
* add PWA install screenshots and README imagery ([#654](https://github.com/s3ntin3l8/mullion-session-manager/issues/654)) ([40e4717](https://github.com/s3ntin3l8/mullion-session-manager/commit/40e4717dbd7a10925596ae782174925e604864cc))
* add ui/Modal with focus trap, Escape, and ARIA; migrate PromoteDialog ([#642](https://github.com/s3ntin3l8/mullion-session-manager/issues/642)) ([a18d10b](https://github.com/s3ntin3l8/mullion-session-manager/commit/a18d10b0caf22dc6a964d35f66ad804e69310763))
* make Settings usable on mobile ([#621](https://github.com/s3ntin3l8/mullion-session-manager/issues/621)) ([0e6c735](https://github.com/s3ntin3l8/mullion-session-manager/commit/0e6c7351185bf3e4bab5e7c54fdf63f87603b331))
* reflow the mobile layout around the on-screen keyboard ([#615](https://github.com/s3ntin3l8/mullion-session-manager/issues/615)) ([9772598](https://github.com/s3ntin3l8/mullion-session-manager/commit/97725988620f0ebb35e6b15409177b1784d835af))
* require confirmation before creating a missing project directory ([#620](https://github.com/s3ntin3l8/mullion-session-manager/issues/620)) ([712e013](https://github.com/s3ntin3l8/mullion-session-manager/commit/712e013256b25820e902789cc97aa30dba20e256))


### Bug Fixes

* bind loopback by default, require explicit MULLION_TRUST_GATEWAY opt-out ([#611](https://github.com/s3ntin3l8/mullion-session-manager/issues/611)) ([341cd3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/341cd3fdb5a353611ea0c619b62d0ffe2fcb753f))
* deduplicate mobile pane chrome and sidebar toggle ([#613](https://github.com/s3ntin3l8/mullion-session-manager/issues/613)) ([df785ad](https://github.com/s3ntin3l8/mullion-session-manager/commit/df785ade2351d3186157dfaef8a5cc3f9ba39ada))
* **deps:** override sharp to ^0.35.0 in the frontend workspace ([#601](https://github.com/s3ntin3l8/mullion-session-manager/issues/601)) ([fded9c4](https://github.com/s3ntin3l8/mullion-session-manager/commit/fded9c477a71fb0a508e9503e2a3f8988b23fef5))
* give every dockview panel heading a left inset, fix panel-body drift ([#650](https://github.com/s3ntin3l8/mullion-session-manager/issues/650)) ([49a4d5c](https://github.com/s3ntin3l8/mullion-session-manager/commit/49a4d5c48907b58c075cdfda263956dab112acfb))
* harden resolveWithinRoots and dock-config against pre-planted symlinks ([#612](https://github.com/s3ntin3l8/mullion-session-manager/issues/612)) ([c98d609](https://github.com/s3ntin3l8/mullion-session-manager/commit/c98d6091dd9ff7c543243c6269d153a211ca7f44))
* overhaul the kanban board's layout, mobile support, and drawer ([#610](https://github.com/s3ntin3l8/mullion-session-manager/issues/610)) ([f11c75d](https://github.com/s3ntin3l8/mullion-session-manager/commit/f11c75dda8cadd0a9645ef558d706c7184bec629))
* run make test/lint/typecheck across both workspaces, fix e2e worktree exclude gap ([#614](https://github.com/s3ntin3l8/mullion-session-manager/issues/614)) ([9dd49b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/9dd49b56b4268fd7a8ced0a49e54a41fe5ef966d))

## [0.2.26](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.25...v0.2.26) (2026-08-10)


### Features

* add per-session cgroup process inventory ([#566](https://github.com/s3ntin3l8/mullion-session-manager/issues/566)) ([eb14e12](https://github.com/s3ntin3l8/mullion-session-manager/commit/eb14e1285428d16eba2010e408330be20e2089cc))
* add sidebar filtering, persisted collapse state, and virtualization ([#583](https://github.com/s3ntin3l8/mullion-session-manager/issues/583)) ([9e52b4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/9e52b4b0f3c13ca1c2103412b32b9ad848b90ce8))
* add terminal scrollback search ([#578](https://github.com/s3ntin3l8/mullion-session-manager/issues/578)) ([84ceae0](https://github.com/s3ntin3l8/mullion-session-manager/commit/84ceae0808078a7f0116e6f5693de81d4f11a8e7))
* capture review findings and auto-return one round to the worker ([#580](https://github.com/s3ntin3l8/mullion-session-manager/issues/580)) ([909aaf9](https://github.com/s3ntin3l8/mullion-session-manager/commit/909aaf98f223802d32eddc96b7afbfb6f68e34e1))
* connection-time SSRF pinning for outbound host/preview connections (issue [#250](https://github.com/s3ntin3l8/mullion-session-manager/issues/250)) ([#567](https://github.com/s3ntin3l8/mullion-session-manager/issues/567)) ([fda6051](https://github.com/s3ntin3l8/mullion-session-manager/commit/fda60513c879d2f18101ab2339d77b40cfd2f129))
* make a project's dock config editable from the UI ([#586](https://github.com/s3ntin3l8/mullion-session-manager/issues/586)) ([919aa1c](https://github.com/s3ntin3l8/mullion-session-manager/commit/919aa1cde7a50b69eba8269b340765755a4f48be))
* open a draft PR when a task enters review ([#574](https://github.com/s3ntin3l8/mullion-session-manager/issues/574)) ([3420d9e](https://github.com/s3ntin3l8/mullion-session-manager/commit/3420d9eed7d6e3af87227d9f65a46328dab18bef))
* search sessions and workspaces from the command palette ([#581](https://github.com/s3ntin3l8/mullion-session-manager/issues/581)) ([3463bbc](https://github.com/s3ntin3l8/mullion-session-manager/commit/3463bbc6813a99089c761d4e162e226aad992f77))
* show PR and CI status on task cards ([#582](https://github.com/s3ntin3l8/mullion-session-manager/issues/582)) ([1497c7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1497c7d1f8af670c55426401c6a6f31f6a0ffde5))
* support dock preview worktrees on remote hosts ([0a39024](https://github.com/s3ntin3l8/mullion-session-manager/commit/0a3902432442003a743d41db01f828bd61a0dd04))
* Task Master support for remote-hosted projects ([36c54d3](https://github.com/s3ntin3l8/mullion-session-manager/commit/36c54d362269e2f7118770237c6e449ff90a4843)), closes [#484](https://github.com/s3ntin3l8/mullion-session-manager/issues/484)
* tell Task Master agents how the loop actually works ([#569](https://github.com/s3ntin3l8/mullion-session-manager/issues/569)) ([2cdfdc4](https://github.com/s3ntin3l8/mullion-session-manager/commit/2cdfdc456cd2e028068b8bd08b93f1853c52229e))


### Bug Fixes

* add keyboard accessibility and focus management to core controls ([#592](https://github.com/s3ntin3l8/mullion-session-manager/issues/592)) ([0773cca](https://github.com/s3ntin3l8/mullion-session-manager/commit/0773ccafdbe248627edc7bf501e02e89307e6bff))
* add timeouts, backpressure, and cleanup guards to git/PTY subprocess plumbing ([#587](https://github.com/s3ntin3l8/mullion-session-manager/issues/587)) ([c9fa821](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9fa8214309a937dfcee3a4ada592fbff3c67eed))
* close CSRF gap, unify auth-token checks, and validate the encryption key length ([#570](https://github.com/s3ntin3l8/mullion-session-manager/issues/570)) ([a30d2ce](https://github.com/s3ntin3l8/mullion-session-manager/commit/a30d2ce17a72ee2a845410311ef198327816429c))
* correct dock worktree restart, GitPanel session open, and pane focus bugs ([#588](https://github.com/s3ntin3l8/mullion-session-manager/issues/588)) ([fbbd4a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/fbbd4a26396a32b4538b242b89c15bc59aad3c29))
* don't open a panel when a task is claimed or retried manually ([#572](https://github.com/s3ntin3l8/mullion-session-manager/issues/572)) ([492d252](https://github.com/s3ntin3l8/mullion-session-manager/commit/492d252aa96835411c029792d49df8829a61ef7b))
* harden preview proxy header forwarding and webhook signature verification ([#575](https://github.com/s3ntin3l8/mullion-session-manager/issues/575)) ([43556df](https://github.com/s3ntin3l8/mullion-session-manager/commit/43556df13fa6bfa5e417cb99ed8a90cafe3b89c1))
* pre-trust a session's worktree so agy doesn't stall on a folder-trust prompt ([#573](https://github.com/s3ntin3l8/mullion-session-manager/issues/573)) ([81db934](https://github.com/s3ntin3l8/mullion-session-manager/commit/81db93481c6bc67f0652b566825f7d743ea57ae3))
* prevent env leakage, state loss, and orphaned sessions in the PTY lifecycle ([#584](https://github.com/s3ntin3l8/mullion-session-manager/issues/584)) ([ce203c6](https://github.com/s3ntin3l8/mullion-session-manager/commit/ce203c6a6914fda1e16b8663c11adb84580e8cbd))
* replace hardcoded /home/bjoern test path with a portable temp dir ([#585](https://github.com/s3ntin3l8/mullion-session-manager/issues/585)) ([7c289fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c289fb9a7fa7b82f674c8a45aabe2fed2f743c1))


### Performance Improvements

* coalesce title_change events instead of persisting every OSC title update ([#593](https://github.com/s3ntin3l8/mullion-session-manager/issues/593)) ([c2f5213](https://github.com/s3ntin3l8/mullion-session-manager/commit/c2f5213ed2e79a360a4ac90f5619b70ffc036942))
* enable WAL mode, add missing indexes, compress static assets, and fix the sessions N+1 ([#591](https://github.com/s3ntin3l8/mullion-session-manager/issues/591)) ([7df0f06](https://github.com/s3ntin3l8/mullion-session-manager/commit/7df0f06c29e850afc3ecee1f0118fc9f4bbfbc39))
* replace whole-store subscriptions with selectors across the frontend ([#571](https://github.com/s3ntin3l8/mullion-session-manager/issues/571)) ([aefffc2](https://github.com/s3ntin3l8/mullion-session-manager/commit/aefffc2869c76041f2b4bbdebda4c8505337b02e))

## [0.2.25](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.24...v0.2.25) (2026-08-09)


### Features

* add per-session event retention cap (issue [#213](https://github.com/s3ntin3l8/mullion-session-manager/issues/213)'s max-events bound) ([#563](https://github.com/s3ntin3l8/mullion-session-manager/issues/563)) ([a97f487](https://github.com/s3ntin3l8/mullion-session-manager/commit/a97f4872dfd518d851dc73a2b6c4392f0edeb7e6))
* browse persisted session-event history in the timeline panel (issue [#213](https://github.com/s3ntin3l8/mullion-session-manager/issues/213), roadmap 4.7) ([#560](https://github.com/s3ntin3l8/mullion-session-manager/issues/560)) ([ecc4e0e](https://github.com/s3ntin3l8/mullion-session-manager/commit/ecc4e0e2f8b75f8f6549dd13d10cd92dd273f262))
* capture cross-host session events, closing the last gap in issue [#213](https://github.com/s3ntin3l8/mullion-session-manager/issues/213) ([#564](https://github.com/s3ntin3l8/mullion-session-manager/issues/564)) ([05b57f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/05b57f00ad543724b859de7b086389fb9eb4bbd5))
* discover Docker Compose services in the Dock (issue [#73](https://github.com/s3ntin3l8/mullion-session-manager/issues/73)) ([#561](https://github.com/s3ntin3l8/mullion-session-manager/issues/561)) ([80dddfe](https://github.com/s3ntin3l8/mullion-session-manager/commit/80dddfee7b5f14389ff056d8238179b2db6f6487))

## [0.2.24](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.23...v0.2.24) (2026-08-08)


### Features

* add iOS home-screen splash screens and fix manifest auth ([#559](https://github.com/s3ntin3l8/mullion-session-manager/issues/559)) ([e7b1ac3](https://github.com/s3ntin3l8/mullion-session-manager/commit/e7b1ac31e9ebeec67523c3e953d7fc362bdc51f0))


### Bug Fixes

* use web-push's default export, not a named import ([#556](https://github.com/s3ntin3l8/mullion-session-manager/issues/556)) ([48ac8f2](https://github.com/s3ntin3l8/mullion-session-manager/commit/48ac8f2e85160b9e687965259208163cd8379956))

## [0.2.23](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.22...v0.2.23) (2026-08-08)


### Features

* add a service worker with auto-update ([#546](https://github.com/s3ntin3l8/mullion-session-manager/issues/546)) ([4c6b768](https://github.com/s3ntin3l8/mullion-session-manager/commit/4c6b768a8cdcfc3ae6f3e2092c32be0fcc83df16))
* add layout-compat shim for tasks panel removal ([#539](https://github.com/s3ntin3l8/mullion-session-manager/issues/539)) ([34c56b5](https://github.com/s3ntin3l8/mullion-session-manager/commit/34c56b5c912a42997c2ac40a7ab1357c7fc4de2d))
* complete the PWA manifest and iOS integration ([#542](https://github.com/s3ntin3l8/mullion-session-manager/issues/542)) ([8f869db](https://github.com/s3ntin3l8/mullion-session-manager/commit/8f869db4d06ddc7ee52397a02d32709d68414d62))
* deep-link to a session via a query param ([#548](https://github.com/s3ntin3l8/mullion-session-manager/issues/548)) ([83c926a](https://github.com/s3ntin3l8/mullion-session-manager/commit/83c926a835772b2e1027f746dce1cac54dc52c94))
* deliver session notifications via web push (backend) ([#550](https://github.com/s3ntin3l8/mullion-session-manager/issues/550)) ([b8a8d11](https://github.com/s3ntin3l8/mullion-session-manager/commit/b8a8d115b255a3bedc5df65d5e50bafbd5e7a13b))
* merge the Tasks panel into a unified Kanban board ([#545](https://github.com/s3ntin3l8/mullion-session-manager/issues/545)) ([2b9ea83](https://github.com/s3ntin3l8/mullion-session-manager/commit/2b9ea8370396dc630c801a2d3773afa330025469))
* open the session timeline from notification rows ([#541](https://github.com/s3ntin3l8/mullion-session-manager/issues/541)) ([a768640](https://github.com/s3ntin3l8/mullion-session-manager/commit/a768640246715a8870e4a1b962374ab3d3f19781))
* persist web push subscriptions and VAPID keys ([#549](https://github.com/s3ntin3l8/mullion-session-manager/issues/549)) ([a214490](https://github.com/s3ntin3l8/mullion-session-manager/commit/a214490a8151f981b5ac5d03be16df8817c9f01c))
* subscribe to web push and handle it in the service worker ([#555](https://github.com/s3ntin3l8/mullion-session-manager/issues/555)) ([ec1530e](https://github.com/s3ntin3l8/mullion-session-manager/commit/ec1530e354e04641713c985cd1708a1defea9793))


### Bug Fixes

* deliver Task Master prompts as agent argv, not a dead SessionStart seed ([#538](https://github.com/s3ntin3l8/mullion-session-manager/issues/538)) ([7c2c381](https://github.com/s3ntin3l8/mullion-session-manager/commit/7c2c38178b7c64541841450b7b4fb395f539caac))
* stop persisting dockview maximization so mobile stays single-pane ([#540](https://github.com/s3ntin3l8/mullion-session-manager/issues/540)) ([c65f5f8](https://github.com/s3ntin3l8/mullion-session-manager/commit/c65f5f89a07e7ec52ebefef88c9026ef818422f5))
* surface missing awaiting_question and background rows in Settings notifications ([#553](https://github.com/s3ntin3l8/mullion-session-manager/issues/553)) ([976724d](https://github.com/s3ntin3l8/mullion-session-manager/commit/976724dc6efbe7a7d63e295eae0cabf77539fb7a))

## [0.2.22](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.21...v0.2.22) (2026-08-07)


### Bug Fixes

* exempt POST /api/webhooks/github from authPlugin ([#534](https://github.com/s3ntin3l8/mullion-session-manager/issues/534)) ([e93ea21](https://github.com/s3ntin3l8/mullion-session-manager/commit/e93ea215ddd8f6118525b4a6095c2afc09169618))
* five /internal/* project routes crash on the agent (no app.db) ([#533](https://github.com/s3ntin3l8/mullion-session-manager/issues/533)) ([f06e138](https://github.com/s3ntin3l8/mullion-session-manager/commit/f06e138b662be0ea9a84039bfbe0a54380ae2a4a))
* remove unauthenticated /users route ([#535](https://github.com/s3ntin3l8/mullion-session-manager/issues/535)) ([9281c2f](https://github.com/s3ntin3l8/mullion-session-manager/commit/9281c2f8ef8ff0788b3ce76ed4480ac7dd8c0256))

## [0.2.21](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.20...v0.2.21) (2026-08-06)


### Features

* agent deployment automation (7.7, [#521](https://github.com/s3ntin3l8/mullion-session-manager/issues/521)) ([#529](https://github.com/s3ntin3l8/mullion-session-manager/issues/529)) ([c1101cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/c1101cbb976ea822b8400768e2bb49101ceda6ca))
* agent-initiated registration & rotating session credentials (7.1, [#245](https://github.com/s3ntin3l8/mullion-session-manager/issues/245)) ([#528](https://github.com/s3ntin3l8/mullion-session-manager/issues/528)) ([bcf0a3e](https://github.com/s3ntin3l8/mullion-session-manager/commit/bcf0a3e5d1f0198d06450a47c457e20980486d00))
* GitHub App private-key rotation ([#519](https://github.com/s3ntin3l8/mullion-session-manager/issues/519)) ([dd19e42](https://github.com/s3ntin3l8/mullion-session-manager/commit/dd19e42257f7fe56d3b4e60dafd948f4da1b09a9))
* graceful agent deregistration on shutdown (7.3, [#248](https://github.com/s3ntin3l8/mullion-session-manager/issues/248)) ([#530](https://github.com/s3ntin3l8/mullion-session-manager/issues/530)) ([1d5d057](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d5d05737b28ac01e36d80dac3ca474a1de598e0))
* heartbeat & agent health status for remote hosts (7.2, [#246](https://github.com/s3ntin3l8/mullion-session-manager/issues/246)) ([#524](https://github.com/s3ntin3l8/mullion-session-manager/issues/524)) ([335b49e](https://github.com/s3ntin3l8/mullion-session-manager/commit/335b49eaf68616d14314490ec42288ffaab0f2e3))
* HMAC-signed primary-&gt;agent requests (7.5, [#249](https://github.com/s3ntin3l8/mullion-session-manager/issues/249)) ([#531](https://github.com/s3ntin3l8/mullion-session-manager/issues/531)) ([19103f9](https://github.com/s3ntin3l8/mullion-session-manager/commit/19103f9622f4ee88d3274704d906600e7497d611))
* per-agent effective-config visibility (7.4, [#247](https://github.com/s3ntin3l8/mullion-session-manager/issues/247)) ([#527](https://github.com/s3ntin3l8/mullion-session-manager/issues/527)) ([20796f8](https://github.com/s3ntin3l8/mullion-session-manager/commit/20796f8fb8308c8f02693836d4c7ef44da6d2927))


### Bug Fixes

* guarantee webhook-registration test teardown and isolate its hooks.sock ([#526](https://github.com/s3ntin3l8/mullion-session-manager/issues/526)) ([9ca9254](https://github.com/s3ntin3l8/mullion-session-manager/commit/9ca9254abe8e500af6acea7e7c71c8b75d4fb6ca))

## [0.2.20](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.19...v0.2.20) (2026-08-06)


### Features

* finish GitHub App token coverage + visibility ([#489](https://github.com/s3ntin3l8/mullion-session-manager/issues/489)) ([#512](https://github.com/s3ntin3l8/mullion-session-manager/issues/512)) ([184fe74](https://github.com/s3ntin3l8/mullion-session-manager/commit/184fe74fa69a29649655fc0d2b0fb15c4a5691aa))
* GitHub App installation tokens for Task Master writes ([#489](https://github.com/s3ntin3l8/mullion-session-manager/issues/489)) ([#504](https://github.com/s3ntin3l8/mullion-session-manager/issues/504)) ([d04e68f](https://github.com/s3ntin3l8/mullion-session-manager/commit/d04e68ffc4645d29316b7d27a886f748d335a8f3))
* GitPanel branch + worktree management ([#442](https://github.com/s3ntin3l8/mullion-session-manager/issues/442)) ([#505](https://github.com/s3ntin3l8/mullion-session-manager/issues/505)) ([72008fd](https://github.com/s3ntin3l8/mullion-session-manager/commit/72008fdc8a3ca74eba79ea5dcf3999b55a6036ef))
* live task-transition events over /ws/tasks ([#488](https://github.com/s3ntin3l8/mullion-session-manager/issues/488)) ([#502](https://github.com/s3ntin3l8/mullion-session-manager/issues/502)) ([07cec40](https://github.com/s3ntin3l8/mullion-session-manager/commit/07cec4053835af46227a6a9dc9c5c84d951709d1))
* retry a failed task (resuming on its preserved branch) and give up on a reviewing one ([#496](https://github.com/s3ntin3l8/mullion-session-manager/issues/496)) ([3681a58](https://github.com/s3ntin3l8/mullion-session-manager/commit/3681a58ee864169e581c9bf6e2260e9aeb481208))
* Skills Manager enable/disable — Claude Code toggle + agy discovery (issue [#467](https://github.com/s3ntin3l8/mullion-session-manager/issues/467)) ([#499](https://github.com/s3ntin3l8/mullion-session-manager/issues/499)) ([ceb28b7](https://github.com/s3ntin3l8/mullion-session-manager/commit/ceb28b73cc0b9b9377d646d93e5738a8016cbd2c))
* Task Master safety envelope — Settings UI ([#480](https://github.com/s3ntin3l8/mullion-session-manager/issues/480)) ([78c997c](https://github.com/s3ntin3l8/mullion-session-manager/commit/78c997cb132ee5f7452d5d7f64f708886b5bb203))
* unlabel handling + live ingest events for webhook task sync ([#490](https://github.com/s3ntin3l8/mullion-session-manager/issues/490)a) ([#510](https://github.com/s3ntin3l8/mullion-session-manager/issues/510)) ([2596cb6](https://github.com/s3ntin3l8/mullion-session-manager/commit/2596cb6a19e2880f01c43807ad1cf947df42bd8f))
* visual git status in sidebar + behind-origin indicator ([#506](https://github.com/s3ntin3l8/mullion-session-manager/issues/506)) ([d9d0bd9](https://github.com/s3ntin3l8/mullion-session-manager/commit/d9d0bd935e17dd2929dd68c4a9479cbb7eb01732))
* webhook registration lifecycle for project add/update/delete ([#490](https://github.com/s3ntin3l8/mullion-session-manager/issues/490)b) ([#511](https://github.com/s3ntin3l8/mullion-session-manager/issues/511)) ([69b4f4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/69b4f4a1e236ece16f39139917651d083d8cc3ba))
* webhook-driven task ingest ([#490](https://github.com/s3ntin3l8/mullion-session-manager/issues/490)) ([#503](https://github.com/s3ntin3l8/mullion-session-manager/issues/503)) ([51e3195](https://github.com/s3ntin3l8/mullion-session-manager/commit/51e31958e9436862af9e3d7bd181f500c75d39ed))


### Bug Fixes

* /ws/github subscribe handshake silently drops every subscription ([#515](https://github.com/s3ntin3l8/mullion-session-manager/issues/515)) ([58b0fb0](https://github.com/s3ntin3l8/mullion-session-manager/commit/58b0fb02299fb51013c850b8ddf6f2cb551f5c46))
* agent-rules.ts's opencode globalDir ignores XDG_CONFIG_HOME ([#500](https://github.com/s3ntin3l8/mullion-session-manager/issues/500)) ([bbf5f7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/bbf5f7d564d984a42bd79990b8fa1b703acd0ee7)), closes [#470](https://github.com/s3ntin3l8/mullion-session-manager/issues/470)
* diff-stat summary in the reviewing issue comment ([#491](https://github.com/s3ntin3l8/mullion-session-manager/issues/491)) ([#501](https://github.com/s3ntin3l8/mullion-session-manager/issues/501)) ([90ae551](https://github.com/s3ntin3l8/mullion-session-manager/commit/90ae551be76eff28ec4a7eddfbf4719796e8608d))
* refuse to bind hooks/control sockets over a live listener ([#507](https://github.com/s3ntin3l8/mullion-session-manager/issues/507)) ([8408407](https://github.com/s3ntin3l8/mullion-session-manager/commit/8408407f4700baf657d596409914dce0d2e377e3))
* resolve an approve-retry 422 to the existing PR instead of failing ([#497](https://github.com/s3ntin3l8/mullion-session-manager/issues/497)) ([408905a](https://github.com/s3ntin3l8/mullion-session-manager/commit/408905ab4327417cc24f26d60b99676548b305de))
* surface GitHub sync failures on the task instead of logging silently ([#495](https://github.com/s3ntin3l8/mullion-session-manager/issues/495)) ([7580637](https://github.com/s3ntin3l8/mullion-session-manager/commit/7580637ee981e1ff05a0214d9424c667affe860b))
* warn and surface it when a review agent's adapter can't receive a seed ([#493](https://github.com/s3ntin3l8/mullion-session-manager/issues/493)) ([aa40625](https://github.com/s3ntin3l8/mullion-session-manager/commit/aa4062537e53e42043876efb69a73eb834517a1e))

## [0.2.19](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.18...v0.2.19) (2026-08-01)


### Features

* GitHub write client + issue state sync (6.4) ([#474](https://github.com/s3ntin3l8/mullion-session-manager/issues/474)) ([1dd6153](https://github.com/s3ntin3l8/mullion-session-manager/commit/1dd6153c0de4ad4a6663f07999ab07dac270b4bb))
* local task entity — optional issue link, board order, worktree tracking (6.9) ([#471](https://github.com/s3ntin3l8/mullion-session-manager/issues/471)) ([1b24c7e](https://github.com/s3ntin3l8/mullion-session-manager/commit/1b24c7ec1ed1a75d9799f5459952abd2be011f3f))
* task -&gt; PR promotion (6.7) ([#475](https://github.com/s3ntin3l8/mullion-session-manager/issues/475)) ([b1ad8e5](https://github.com/s3ntin3l8/mullion-session-manager/commit/b1ad8e5b9821fcf7936d61e763653eaae4d060af))
* task state machine, REST API, auto-claim + safety envelope (6.2) ([#473](https://github.com/s3ntin3l8/mullion-session-manager/issues/473)) ([9200a4b](https://github.com/s3ntin3l8/mullion-session-manager/commit/9200a4bbd375543020ebd7a4a7dede36b115b6c1))
* Tasks panel — task board, detail view, claim/approve/reject (6.5/[#218](https://github.com/s3ntin3l8/mullion-session-manager/issues/218)) ([#477](https://github.com/s3ntin3l8/mullion-session-manager/issues/477)) ([61fe38e](https://github.com/s3ntin3l8/mullion-session-manager/commit/61fe38e1a79e56c735e18705dbbf2356150d6dd5))
* worktree lifecycle — remote proxy, clean-check removal, pruneOrphans (6.8) ([#476](https://github.com/s3ntin3l8/mullion-session-manager/issues/476)) ([c8fc6f0](https://github.com/s3ntin3l8/mullion-session-manager/commit/c8fc6f05db42e2ac19281d7acf6a07d11e05bff1))

## [0.2.18](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.17...v0.2.18) (2026-08-01)


### Features

* Agent Rules Editor — visual editor for CLAUDE.md/AGENTS.md/GEMINI.md ([#458](https://github.com/s3ntin3l8/mullion-session-manager/issues/458)) ([a872ce1](https://github.com/s3ntin3l8/mullion-session-manager/commit/a872ce1081b6242a84fbc4e63d62d67a2387fb07))
* extend agent-guide auto-inject to opencode ([#457](https://github.com/s3ntin3l8/mullion-session-manager/issues/457)) ([c7f5ace](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7f5ace29120690ee7eababe7825a223f01a1ca9))
* extend SessionStart agent-guide auto-inject to agy ([#456](https://github.com/s3ntin3l8/mullion-session-manager/issues/456)) ([bf45a82](https://github.com/s3ntin3l8/mullion-session-manager/commit/bf45a82c72b5e3b1d722352e7b6825bc4cd06e7c))
* extend SessionStart agent-guide auto-inject to Codex ([#455](https://github.com/s3ntin3l8/mullion-session-manager/issues/455)) ([74280a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/74280a2bcbb138364e922919166bad62404dfb44))
* Skills Manager enable/disable — Codex + opencode (issue [#463](https://github.com/s3ntin3l8/mullion-session-manager/issues/463)) ([#469](https://github.com/s3ntin3l8/mullion-session-manager/issues/469)) ([c7a63e2](https://github.com/s3ntin3l8/mullion-session-manager/commit/c7a63e25954288727b1ddf23b05ad6b086ee49c4))
* Visual Skills Manager — discovery slice (issue [#432](https://github.com/s3ntin3l8/mullion-session-manager/issues/432)) ([#459](https://github.com/s3ntin3l8/mullion-session-manager/issues/459)) ([a2bcec7](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2bcec75b5da19d2bc5959d0f21b1a83324b06f3))


### Bug Fixes

* don't latch "finished" while background work is outstanding ([#453](https://github.com/s3ntin3l8/mullion-session-manager/issues/453)) ([0d974e6](https://github.com/s3ntin3l8/mullion-session-manager/commit/0d974e670c4fc34a26ec228465ccb72121b7eba0))
* prune stale Codex hook groups across Mullion releases ([#464](https://github.com/s3ntin3l8/mullion-session-manager/issues/464)) ([4c24357](https://github.com/s3ntin3l8/mullion-session-manager/commit/4c2435754c70e41a020e176679c3305e4ae020af))
* remove agy's dead SessionEnd hook registration ([#465](https://github.com/s3ntin3l8/mullion-session-manager/issues/465)) ([5cf554b](https://github.com/s3ntin3l8/mullion-session-manager/commit/5cf554bf38018fd96e4de7ee5c8eaf7d0424ebd2))
* stop dropping sibling messages ahead of a blocking hook reply ([#466](https://github.com/s3ntin3l8/mullion-session-manager/issues/466)) ([326b359](https://github.com/s3ntin3l8/mullion-session-manager/commit/326b359ac9b0a61724c966218cef89e23ad70f53))

## [0.2.17](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.16...v0.2.17) (2026-07-31)


### Features

* add Settings UI for auto-open child panels and per-parent child cap ([#450](https://github.com/s3ntin3l8/mullion-session-manager/issues/450)) ([21d9081](https://github.com/s3ntin3l8/mullion-session-manager/commit/21d9081a2eca04d1cd3fe2db51d3c3ee1f0d8a96))
* opt-in Ctrl+V paste and Ctrl+C copy chords in the terminal ([#443](https://github.com/s3ntin3l8/mullion-session-manager/issues/443)) ([34e6712](https://github.com/s3ntin3l8/mullion-session-manager/commit/34e67123676193413c15fd1d09b103f4e251be2f))
* settings UI for session event persistence + retention ([#445](https://github.com/s3ntin3l8/mullion-session-manager/issues/445)) ([#452](https://github.com/s3ntin3l8/mullion-session-manager/issues/452)) ([af9497a](https://github.com/s3ntin3l8/mullion-session-manager/commit/af9497aa92591d16401aaedf466add02eede18ab))

## [0.2.16](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.15...v0.2.16) (2026-07-30)


### Features

* add GET /api/previews list-all route, previews.list op, list_previews MCP tool, mullion preview list ([#418](https://github.com/s3ntin3l8/mullion-session-manager/issues/418)) ([5b13d7d](https://github.com/s3ntin3l8/mullion-session-manager/commit/5b13d7dbb4c1520832824436b12ec1cdfeeae312))
* add mullion agent guide doc with SessionStart auto-inject (issue [#405](https://github.com/s3ntin3l8/mullion-session-manager/issues/405)) ([#419](https://github.com/s3ntin3l8/mullion-session-manager/issues/419)) ([8c15e8b](https://github.com/s3ntin3l8/mullion-session-manager/commit/8c15e8bc15341bf683848edec90f77a83ab9b93c))
* add mullion CLI over the control socket ([#402](https://github.com/s3ntin3l8/mullion-session-manager/issues/402)) ([2bf04cb](https://github.com/s3ntin3l8/mullion-session-manager/commit/2bf04cb6ab2e7a32f46d65b8cc352c9fac2ad000))
* agent-attribution envelope for subagent hooks, delete fork/join ([#416](https://github.com/s3ntin3l8/mullion-session-manager/issues/416)) ([1712103](https://github.com/s3ntin3l8/mullion-session-manager/commit/171210329ddcf2ca4446a32ccceb77a212e4d3b3))
* auto-detect dev servers in plain sessions and offer to wire up the preview (issue [#404](https://github.com/s3ntin3l8/mullion-session-manager/issues/404)) ([#422](https://github.com/s3ntin3l8/mullion-session-manager/issues/422)) ([3c60c66](https://github.com/s3ntin3l8/mullion-session-manager/commit/3c60c66332085b3c740f0603d4662a74578e2acb))
* browser actions over the control socket ([#189](https://github.com/s3ntin3l8/mullion-session-manager/issues/189)) ([#401](https://github.com/s3ntin3l8/mullion-session-manager/issues/401)) ([6b85b4d](https://github.com/s3ntin3l8/mullion-session-manager/commit/6b85b4d05ed836ec0d0435ef1f98685ab166768c))
* browser download management (issue [#381](https://github.com/s3ntin3l8/mullion-session-manager/issues/381)) ([#434](https://github.com/s3ntin3l8/mullion-session-manager/issues/434)) ([a21393a](https://github.com/s3ntin3l8/mullion-session-manager/commit/a21393a9b3e27f1148f35350b70b02227d8ff2a5))
* browser frame/iframe support via a frame field (issue [#382](https://github.com/s3ntin3l8/mullion-session-manager/issues/382)) ([#429](https://github.com/s3ntin3l8/mullion-session-manager/issues/429)) ([2770d3c](https://github.com/s3ntin3l8/mullion-session-manager/commit/2770d3ca8aa3f939c11df43d5c8e30c3b823c9cd))
* hierarchical sidebar + child-panel layout (issues [#195](https://github.com/s3ntin3l8/mullion-session-manager/issues/195), [#194](https://github.com/s3ntin3l8/mullion-session-manager/issues/194)) ([#430](https://github.com/s3ntin3l8/mullion-session-manager/issues/430)) ([1896b4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/1896b4a7d4c0b9a010f0029176e862eba752d118))
* mullion MCP session/project/preview tools ([#406](https://github.com/s3ntin3l8/mullion-session-manager/issues/406)) ([aec8e33](https://github.com/s3ntin3l8/mullion-session-manager/commit/aec8e332c42626cf27b92ad2fdbf56057e4483bd))
* notification events over the control socket ([#188](https://github.com/s3ntin3l8/mullion-session-manager/issues/188)) ([#400](https://github.com/s3ntin3l8/mullion-session-manager/issues/400)) ([6b65304](https://github.com/s3ntin3l8/mullion-session-manager/commit/6b653048e97b0227bfdb72f65ab34376e60e6667))
* package and document the mullion CLI ([#403](https://github.com/s3ntin3l8/mullion-session-manager/issues/403)) ([90f5f70](https://github.com/s3ntin3l8/mullion-session-manager/commit/90f5f702586ea247c9eb99853becc0f4f1683eba))
* parentSessionId session lineage + agent-spawned child sessions (issue [#193](https://github.com/s3ntin3l8/mullion-session-manager/issues/193), 5.3b) ([#426](https://github.com/s3ntin3l8/mullion-session-manager/issues/426)) ([90c0e71](https://github.com/s3ntin3l8/mullion-session-manager/commit/90c0e715f3eb4a45f08170c220ff16b02b3f0666))
* per-child session control + Phase 5 wrap-up (issue [#196](https://github.com/s3ntin3l8/mullion-session-manager/issues/196), 5.6) ([#435](https://github.com/s3ntin3l8/mullion-session-manager/issues/435)) ([8e8215f](https://github.com/s3ntin3l8/mullion-session-manager/commit/8e8215f53442483d5cc6057076eead2d8a43d667))
* persistent session event history — storage, retention, and query surface (issue [#213](https://github.com/s3ntin3l8/mullion-session-manager/issues/213), 4.7) ([#421](https://github.com/s3ntin3l8/mullion-session-manager/issues/421)) ([cfed4ce](https://github.com/s3ntin3l8/mullion-session-manager/commit/cfed4ce8160def683c620e828cb552f39f4488db))
* preview-host auth token (issue [#383](https://github.com/s3ntin3l8/mullion-session-manager/issues/383)) ([#427](https://github.com/s3ntin3l8/mullion-session-manager/issues/427)) ([1bc1b54](https://github.com/s3ntin3l8/mullion-session-manager/commit/1bc1b5448fd1a3ef2597abb4db78f471edafe29f))
* PTY I/O over the control socket ([#186](https://github.com/s3ntin3l8/mullion-session-manager/issues/186)) ([#399](https://github.com/s3ntin3l8/mullion-session-manager/issues/399)) ([c9065a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/c9065a3ad53e338c585e0456a1c2ebafd974bbc8))
* session lifecycle over the control socket (4.3) ([#398](https://github.com/s3ntin3l8/mullion-session-manager/issues/398)) ([b88bdd6](https://github.com/s3ntin3l8/mullion-session-manager/commit/b88bdd6130be2b0801a7c2adf45d146208592d43))
* subagent registry, additive to subagentCount ([#417](https://github.com/s3ntin3l8/mullion-session-manager/issues/417)) ([5ef34f4](https://github.com/s3ntin3l8/mullion-session-manager/commit/5ef34f4345dfa8af0cf9eec1e4637ad6b4fa430b))
* subagent rows in sidebar + timeline grouping by subagent ([#425](https://github.com/s3ntin3l8/mullion-session-manager/issues/425)) ([7496227](https://github.com/s3ntin3l8/mullion-session-manager/commit/74962273cef55ce92be81c064ad34a3c3a3ab372))
* Unix control socket transport (4.1) ([#396](https://github.com/s3ntin3l8/mullion-session-manager/issues/396)) ([2c4acad](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c4acad741d180a2150915b0bc0651890813919e))


### Bug Fixes

* MCP browser_action hook path missing fill/snapshot/eval/screenshot ([#424](https://github.com/s3ntin3l8/mullion-session-manager/issues/424)) ([04873a2](https://github.com/s3ntin3l8/mullion-session-manager/commit/04873a2b66837d731e29f67c02c2a2e5b5900bae))
* mullion CLI browser validation gaps and resolveAndAttach sessionId guard ([#411](https://github.com/s3ntin3l8/mullion-session-manager/issues/411)) ([80b908e](https://github.com/s3ntin3l8/mullion-session-manager/commit/80b908eb35a2cb714d63b34a6ce64933ebc0ed53))

## [0.2.15](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.14...v0.2.15) (2026-07-28)


### Features

* agent browser automation API, MCP tools, and console access ([#379](https://github.com/s3ntin3l8/mullion-session-manager/issues/379)) ([d2e5313](https://github.com/s3ntin3l8/mullion-session-manager/commit/d2e5313ac07c31675fc38f985a9e96de64ad8d3e))
* iframe browser reliability, layout persistence, labels, and follow-agent URL sync ([#380](https://github.com/s3ntin3l8/mullion-session-manager/issues/380)) ([632acfd](https://github.com/s3ntin3l8/mullion-session-manager/commit/632acfd21a0ece5bd6ffb6f93745e8fa09c9eca5))


### Bug Fixes

* auto-redirect sessionsDir to short /tmp/ path when socket path exceeds 100 bytes ([1958957](https://github.com/s3ntin3l8/mullion-session-manager/commit/1958957632fd214b01df835ad2e6a29ab4181386))
* make browser-cookie-import decryption-skip test deterministic ([4b7e3c0](https://github.com/s3ntin3l8/mullion-session-manager/commit/4b7e3c05c8025c869c41e37f0d0566cad335ec26))
* unwrap jobs array + redirect sessionsDir when socket path exceeds 108 byte limit ([79b565c](https://github.com/s3ntin3l8/mullion-session-manager/commit/79b565c3d1984067f58638bd203f435f5fc54f91))
* unwrap jobs array + redirect sessionsDir when socket path exceeds 108 byte limit ([79b565c](https://github.com/s3ntin3l8/mullion-session-manager/commit/79b565c3d1984067f58638bd203f435f5fc54f91))
* unwrap jobs array in /actions/:runId/jobs response ([d17fbbc](https://github.com/s3ntin3l8/mullion-session-manager/commit/d17fbbc0372310c3f4b6fffd193c7a9bfb6159d4))

## [0.2.14](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.13...v0.2.14) (2026-07-27)


### Features

* GitHub integration Phase 2 — webhooks, adaptive poller, job-level detail, inline logs ([1e82428](https://github.com/s3ntin3l8/mullion-session-manager/commit/1e824280dc14c1a6c16ed034f4c2dae4944262b5))


### Bug Fixes

* Ctrl+C in dock monitor terminals should copy, not send SIGINT ([6a71183](https://github.com/s3ntin3l8/mullion-session-manager/commit/6a711837ff7ff0262fcf1effb86a938782c83f14))

## [0.2.13](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.12...v0.2.13) (2026-07-27)


### Features

* auto-derive diff base ref via base=AUTO sentinel, add test coverage ([27e0505](https://github.com/s3ntin3l8/mullion-session-manager/commit/27e050561e47a89724184c078a27cfba153c058a))
* render per-file unified diff when clicking sidebar file-change chip ([#262](https://github.com/s3ntin3l8/mullion-session-manager/issues/262)) ([0981b6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/0981b6edf7d84f6ad6928e2d9c736e770a4f6b5d))


### Bug Fixes

* restore CustomSelect portal theme classes and fix scroll-close ([#373](https://github.com/s3ntin3l8/mullion-session-manager/issues/373)) ([321b6db](https://github.com/s3ntin3l8/mullion-session-manager/commit/321b6db96a86a0ed7abb04b57ecfa93a92168845))

## [0.2.12](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.11...v0.2.12) (2026-07-27)


### Features

* background git auto-fetch with per-project toggle ([#369](https://github.com/s3ntin3l8/mullion-session-manager/issues/369)) ([#372](https://github.com/s3ntin3l8/mullion-session-manager/issues/372)) ([b1e543d](https://github.com/s3ntin3l8/mullion-session-manager/commit/b1e543d5fd8b7c612245293011403bf499480467))
* wire opencode v2 events (question/permission/todo/session_diff) into Mullion's session status ([45d2cc0](https://github.com/s3ntin3l8/mullion-session-manager/commit/45d2cc02610ddea6f8857f104f39cf72cb164ae5))


### Bug Fixes

* portal CustomSelect dropdown to body and integrate dev server URL into monitor header ([7e09d40](https://github.com/s3ntin3l8/mullion-session-manager/commit/7e09d40e1167ec1949808b85307cd0d2d8154254))

## [0.2.11](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.10...v0.2.11) (2026-07-26)


### Features

* add inline rename to sidebar session rows ([#364](https://github.com/s3ntin3l8/mullion-session-manager/issues/364)) ([5575f06](https://github.com/s3ntin3l8/mullion-session-manager/commit/5575f06eeea1f466ca57ed89771a765de542d9ab))
* add staleness sweep for blocked/busy session statuses in reconciler ([#320](https://github.com/s3ntin3l8/mullion-session-manager/issues/320)) ([#349](https://github.com/s3ntin3l8/mullion-session-manager/issues/349)) ([b4f69b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/b4f69b91d77025e5c2ad82bbc815d7c9fde9f074))
* Chrome-like browser toolbar, auto-prepend scheme, and favorites in external mode ([#333](https://github.com/s3ntin3l8/mullion-session-manager/issues/333)) ([85ad1ab](https://github.com/s3ntin3l8/mullion-session-manager/commit/85ad1ab6e3d928c14ad10d9a8b8d71cb85542f21))
* consume agent hook-capability map in UI ([#319](https://github.com/s3ntin3l8/mullion-session-manager/issues/319)) ([#348](https://github.com/s3ntin3l8/mullion-session-manager/issues/348)) ([19a3b7b](https://github.com/s3ntin3l8/mullion-session-manager/commit/19a3b7b8009fb74a8ff80b842d2d31b9450a9b9d))
* desktop notifications for backgrounded dockview panes ([#322](https://github.com/s3ntin3l8/mullion-session-manager/issues/322)) ([#356](https://github.com/s3ntin3l8/mullion-session-manager/issues/356)) ([6f25d8c](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f25d8c164f7101117d0acc5a2e226afc7ed93c5))
* per-status notification matrix in Settings ([#318](https://github.com/s3ntin3l8/mullion-session-manager/issues/318)) ([#354](https://github.com/s3ntin3l8/mullion-session-manager/issues/354)) ([6ca1fd7](https://github.com/s3ntin3l8/mullion-session-manager/commit/6ca1fd7abe4d6fba3122f10f68d7b3e2677292db))
* replace native selects with CustomSelect component ([#359](https://github.com/s3ntin3l8/mullion-session-manager/issues/359)) ([e46af99](https://github.com/s3ntin3l8/mullion-session-manager/commit/e46af99d04d0d2de5ab7b734dfe2ddd35e57c5b4))
* wire agy and opencode remaining hook surfaces ([#321](https://github.com/s3ntin3l8/mullion-session-manager/issues/321)) ([#355](https://github.com/s3ntin3l8/mullion-session-manager/issues/355)) ([7fd21ce](https://github.com/s3ntin3l8/mullion-session-manager/commit/7fd21ce144f1a26cc6e2218733bbd6a8f9fb4e6d))


### Bug Fixes

* align Launchers & agents settings table into a shared grid ([#362](https://github.com/s3ntin3l8/mullion-session-manager/issues/362)) ([7869d71](https://github.com/s3ntin3l8/mullion-session-manager/commit/7869d71db595b7d0c82f27c65332c817230d7bfb))
* detect worktree branch for opencode sessions via tool.execute.after hook ([#367](https://github.com/s3ntin3l8/mullion-session-manager/issues/367)) ([b3f48a3](https://github.com/s3ntin3l8/mullion-session-manager/commit/b3f48a3d40b27d540260a4ef3b18f78f8acecaa7))
* persist rich session state across backend restart and detect stale hook sets ([#323](https://github.com/s3ntin3l8/mullion-session-manager/issues/323)) ([#350](https://github.com/s3ntin3l8/mullion-session-manager/issues/350)) ([574f472](https://github.com/s3ntin3l8/mullion-session-manager/commit/574f472f37987e119eaff3dbb29944ad4efb8a33))
* prevent layout shift when skip-permissions toggle appears in CommandPalette ([#360](https://github.com/s3ntin3l8/mullion-session-manager/issues/360)) ([2f11730](https://github.com/s3ntin3l8/mullion-session-manager/commit/2f11730edfaabe52a49fbbf903c2eb3492b9d852))
* print explicit allow decision for agy PreToolUse non-gate path ([#366](https://github.com/s3ntin3l8/mullion-session-manager/issues/366)) ([8619182](https://github.com/s3ntin3l8/mullion-session-manager/commit/8619182b4e0a6363417c188ab78052b771553aab))
* resolve stale session status for opencode and claude code ([1a39522](https://github.com/s3ntin3l8/mullion-session-manager/commit/1a39522002c5b89a95a15f763e7fd000c5ead7ca))
* resolve stale session status for opencode and claude code ([c5b0314](https://github.com/s3ntin3l8/mullion-session-manager/commit/c5b0314fec4fed4f1d56b0f6047535c7efa1f53e))
* resolve stale session status for opencode and claude code ([#363](https://github.com/s3ntin3l8/mullion-session-manager/issues/363)) ([1a39522](https://github.com/s3ntin3l8/mullion-session-manager/commit/1a39522002c5b89a95a15f763e7fd000c5ead7ca))
* surface matched adapter emits on session for accurate capability lookup ([#351](https://github.com/s3ntin3l8/mullion-session-manager/issues/351)) ([#353](https://github.com/s3ntin3l8/mullion-session-manager/issues/353)) ([0c7258b](https://github.com/s3ntin3l8/mullion-session-manager/commit/0c7258b0c1b8d474a9b6d60e184da15860fa1153))

## [0.2.10](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.9...v0.2.10) (2026-07-26)


### Features

* add Finished column to Kanban board distinct from Needs Attention ([#337](https://github.com/s3ntin3l8/mullion-session-manager/issues/337)) ([8b48a95](https://github.com/s3ntin3l8/mullion-session-manager/commit/8b48a95210ee891b5170d2e6296121e760d2a7e7))
* dock branch selector with preview worktree + live sync ([#341](https://github.com/s3ntin3l8/mullion-session-manager/issues/341)) ([91aa83c](https://github.com/s3ntin3l8/mullion-session-manager/commit/91aa83cb58c8828f013d19875c60ca540fa4c7a9))


### Bug Fixes

* close worktree branch detection gaps for opencode sessions and relative paths ([#343](https://github.com/s3ntin3l8/mullion-session-manager/issues/343)) ([e62ffdd](https://github.com/s3ntin3l8/mullion-session-manager/commit/e62ffdd5fabd05d3bb14755a6ba719535f9eb7dc))
* make launcher permissions toggle universal with per-agent badges ([022677d](https://github.com/s3ntin3l8/mullion-session-manager/commit/022677d5b9ec3f8b8abda92bc92e3e77ead5a194))
* resolve brace-expansion DoS (CVE-2026-14257) ([23ed92f](https://github.com/s3ntin3l8/mullion-session-manager/commit/23ed92f0de805f45ae1078def8c962ac7ab9f53e))
* session statuses must survive a glance and clear when answered ([#346](https://github.com/s3ntin3l8/mullion-session-manager/issues/346)) ([c359220](https://github.com/s3ntin3l8/mullion-session-manager/commit/c35922066dc8513d43265416449cbda5f2a435e2))

## [0.2.9](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.8...v0.2.9) (2026-07-25)


### Features

* add worktree/branch selector to dock monitor launcher ([7bbbafb](https://github.com/s3ntin3l8/mullion-session-manager/commit/7bbbafbd06a5dbc127c02740674876efe9747259))
* open GitPanel and GitHubPanel as float by default when tiled panels exist ([#336](https://github.com/s3ntin3l8/mullion-session-manager/issues/336)) ([d75345c](https://github.com/s3ntin3l8/mullion-session-manager/commit/d75345cb10f3dca0669f7b831f039b11bd18f8e5))


### Bug Fixes

* address review feedback on worktree selector ([6c619fb](https://github.com/s3ntin3l8/mullion-session-manager/commit/6c619fbe588923b414ea0f371b474cab934ae944))
* close worktree/branch detection gaps for chained commands and stale cwd ([#335](https://github.com/s3ntin3l8/mullion-session-manager/issues/335)) ([6e7f21e](https://github.com/s3ntin3l8/mullion-session-manager/commit/6e7f21e88702a7215bda1c0e5ac9afd7690b0e3b))
* persist hook tokens so hooks survive a Mullion restart ([#328](https://github.com/s3ntin3l8/mullion-session-manager/issues/328)) ([20ca99f](https://github.com/s3ntin3l8/mullion-session-manager/commit/20ca99fad656c0db60a7af6e41cc8800c0b5ef06))
* **preview:** stop leaking forwarded headers to previewed dev servers ([#324](https://github.com/s3ntin3l8/mullion-session-manager/issues/324)) ([ed802b2](https://github.com/s3ntin3l8/mullion-session-manager/commit/ed802b263a8b69bfef78a6028376083857e28a5b))
* sidebar status label overflow and invisible panel-body click highlight ([#329](https://github.com/s3ntin3l8/mullion-session-manager/issues/329)) ([c495d3f](https://github.com/s3ntin3l8/mullion-session-manager/commit/c495d3fe1548348969ceff4ad48d1b32cda62c8f))
* stop dock terminals from corrupting other panes' WebGL glyphs ([#325](https://github.com/s3ntin3l8/mullion-session-manager/issues/325)) ([e137683](https://github.com/s3ntin3l8/mullion-session-manager/commit/e137683e353be3bfa21f0b48d1633ee63f68d91f))
* stop transient tool failures from masking live status prompts ([#327](https://github.com/s3ntin3l8/mullion-session-manager/issues/327)) ([bff86c7](https://github.com/s3ntin3l8/mullion-session-manager/commit/bff86c7b84f17f8161dec3025bd2b172546c9508))

## [0.2.8](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.7...v0.2.8) (2026-07-25)


### Features

* extend surfaced session statuses beyond idle/working/needs-input/exited ([#316](https://github.com/s3ntin3l8/mullion-session-manager/issues/316)) ([f6f69c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/f6f69c1e2487731210df688c8a46a2557b1b7ecb))

## [0.2.7](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.6...v0.2.7) (2026-07-25)


### Features

* add skip-permissions launcher option ([a439fcd](https://github.com/s3ntin3l8/mullion-session-manager/commit/a439fcda08f493bc433cdfba4b475c1e9691d909))
* session highlight and workspace switching on sidebar click ([48750df](https://github.com/s3ntin3l8/mullion-session-manager/commit/48750df5ef745269a7729901d49893eee2b1b50d))


### Bug Fixes

* make agy PreToolUse review gate opt-in behind MULLION_REVIEW_GATE_ENABLED ([#311](https://github.com/s3ntin3l8/mullion-session-manager/issues/311)) ([09dcc6e](https://github.com/s3ntin3l8/mullion-session-manager/commit/09dcc6e94a7c550c87c7273c27e45e3102934710)), closes [#264](https://github.com/s3ntin3l8/mullion-session-manager/issues/264)
* restore per-session git branch/PR detection dropped by a rebase ([#314](https://github.com/s3ntin3l8/mullion-session-manager/issues/314)) ([f66a231](https://github.com/s3ntin3l8/mullion-session-manager/commit/f66a23117ed3ac5872b02c9ba75b53fe441976e7))

## [0.2.6](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.5...v0.2.6) (2026-07-24)


### Bug Fixes

* force TERM=xterm-256color in session shells (agy loses colors) ([c38bab8](https://github.com/s3ntin3l8/mullion-session-manager/commit/c38bab89ab4c8ab1d6a48fb01d40644a67ab2f5c))

## [0.2.5](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.4...v0.2.5) (2026-07-24)


### Features

* agent browser automation API (3.5) ([33213ed](https://github.com/s3ntin3l8/mullion-session-manager/commit/33213ede5a6275bef5424d2b865fe812bc5b39ea))
* BrowserPane dockview component (3.3) ([4f87e2d](https://github.com/s3ntin3l8/mullion-session-manager/commit/4f87e2d37d42b01860b8e075de41b4140165b518)), closes [#181](https://github.com/s3ntin3l8/mullion-session-manager/issues/181)
* cookie/session import (3.6) ([#302](https://github.com/s3ntin3l8/mullion-session-manager/issues/302)) ([f37f88b](https://github.com/s3ntin3l8/mullion-session-manager/commit/f37f88b9f7b158ad00154effcb7a22f9a73435bc))
* deterministic hook signal detection for Claude Code sessions ([e225f58](https://github.com/s3ntin3l8/mullion-session-manager/commit/e225f58e03f60fd464b78de5d33277323710ac43))
* deterministic hook signal detection for Codex and agy sessions ([#301](https://github.com/s3ntin3l8/mullion-session-manager/issues/301)) ([4e715af](https://github.com/s3ntin3l8/mullion-session-manager/commit/4e715afbc3328620d3cf7f08da7b2355975cdae1))
* hook-based git branch and worktree detection for all agents ([#299](https://github.com/s3ntin3l8/mullion-session-manager/issues/299)) ([a225574](https://github.com/s3ntin3l8/mullion-session-manager/commit/a2255744c0731f026aecdc1a0776d817741218a2))
* map opencode permission.updated and session.error to dedicated protocol kinds ([#303](https://github.com/s3ntin3l8/mullion-session-manager/issues/303)) ([079b16e](https://github.com/s3ntin3l8/mullion-session-manager/commit/079b16ed9e050af11caeb142bbbef4f628f8e2cf))
* Playwright browser manager (3.1) ([a6f4120](https://github.com/s3ntin3l8/mullion-session-manager/commit/a6f41208c66ba4a6cbb4e46da77e1b289abfd83d))
* promote_to_worktree MCP config for AGY adapter (issue [#253](https://github.com/s3ntin3l8/mullion-session-manager/issues/253)) ([2df4d7c](https://github.com/s3ntin3l8/mullion-session-manager/commit/2df4d7c7f61e1bf71dd4f0d84bd100fd8a980773))
* promote_to_worktree tool for OpenCode plugin ([#286](https://github.com/s3ntin3l8/mullion-session-manager/issues/286)) ([93f70db](https://github.com/s3ntin3l8/mullion-session-manager/commit/93f70db9d08245fae1cebc76f6fbeb425536869b))
* session-to-browser binding (3.4) ([e80ead7](https://github.com/s3ntin3l8/mullion-session-manager/commit/e80ead7b1dde89709e510bb6802c2f90d04a25ce))
* WebSocket browser frame streaming (3.2) ([1d2da4a](https://github.com/s3ntin3l8/mullion-session-manager/commit/1d2da4a2df0230d99d7f326847d5989b217a3d40))


### Bug Fixes

* worktree branch selector layout and terminal overflow menu promote action ([#294](https://github.com/s3ntin3l8/mullion-session-manager/issues/294)) ([cad9016](https://github.com/s3ntin3l8/mullion-session-manager/commit/cad90163e98a91e5e11939bb336a51ca9350d8fa))

## [0.2.4](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.3...v0.2.4) (2026-07-24)


### Features

* agent spawner — worktree isolation + claim endpoint (2.5.2) ([#280](https://github.com/s3ntin3l8/mullion-session-manager/issues/280)) ([ff6cc50](https://github.com/s3ntin3l8/mullion-session-manager/commit/ff6cc5036e70a1661b95e8fee7f1db680cb352b4))
* interactive worktree isolation — launcher toggle + promote-to-worktree ([#277](https://github.com/s3ntin3l8/mullion-session-manager/issues/277)) ([66c2461](https://github.com/s3ntin3l8/mullion-session-manager/commit/66c2461a321060583313be0911b878b02d20c83c))
* manual claim UI in existing sidebar (2.5.3) ([#281](https://github.com/s3ntin3l8/mullion-session-manager/issues/281)) ([a27c280](https://github.com/s3ntin3l8/mullion-session-manager/commit/a27c280fc308936678f6650c54d0eaee246b8481))
* surface pending Codex hook-trust in the UI ([#284](https://github.com/s3ntin3l8/mullion-session-manager/issues/284)) ([9d2ebe8](https://github.com/s3ntin3l8/mullion-session-manager/commit/9d2ebe8d1d6e8308cbe390b19a6fe509db4a590c))
* task watcher — minimal GitHub-labeled-issue poller (2.5.1) ([#279](https://github.com/s3ntin3l8/mullion-session-manager/issues/279)) ([a6a280c](https://github.com/s3ntin3l8/mullion-session-manager/commit/a6a280c376f7b1c34fb4d800b595f7aba139d4fb))


### Bug Fixes

* harden attention hooks — output-immune permission flags, codex trust fallback, opencode notification parity ([#285](https://github.com/s3ntin3l8/mullion-session-manager/issues/285)) ([22daaab](https://github.com/s3ntin3l8/mullion-session-manager/commit/22daaab5ad7bfdd3598c7897dcf3012765415418))

## [0.2.3](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.2...v0.2.3) (2026-07-24)


### Bug Fixes

* attention flag survives workspace reopen, drive it off agent hooks not byte-guessing ([#275](https://github.com/s3ntin3l8/mullion-session-manager/issues/275)) ([dc8552c](https://github.com/s3ntin3l8/mullion-session-manager/commit/dc8552cf1a94f2b1a8cf77d7991417c04c592681))
* show a session's live git worktree in the sidebar ([#276](https://github.com/s3ntin3l8/mullion-session-manager/issues/276)) ([492e1b9](https://github.com/s3ntin3l8/mullion-session-manager/commit/492e1b9d01353ea4ddf5d9001ae3bb8683165edb))
* stop opencode's plugin loader from crashing on startup ([#272](https://github.com/s3ntin3l8/mullion-session-manager/issues/272)) ([563c4e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/563c4e78036b10cd0122457a454db91aad23ea8e))
* trim Kanban exited column, add Idle column, fix overlay bleed-through ([#274](https://github.com/s3ntin3l8/mullion-session-manager/issues/274)) ([9956d4f](https://github.com/s3ntin3l8/mullion-session-manager/commit/9956d4f2feedf7d54418153c6e47644c672aa9f0))

## [0.2.2](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.1...v0.2.2) (2026-07-24)


### Bug Fixes

* resolve systemd unit at runtime for self-update, rename unit to mullion.service ([#267](https://github.com/s3ntin3l8/mullion-session-manager/issues/267)) ([07c0047](https://github.com/s3ntin3l8/mullion-session-manager/commit/07c0047bada9ac96fc5ac99aca19e90bfdcf3094))

## [0.2.1](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.2.0...v0.2.1) (2026-07-24)


### Features

* agent hook socket + MULLION_HOOK_SOCKET env injection ([#254](https://github.com/s3ntin3l8/mullion-session-manager/issues/254)) ([374f5ba](https://github.com/s3ntin3l8/mullion-session-manager/commit/374f5ba79af7b80580923490d947ec280169a7a9))
* agy (Antigravity CLI) hook integration ([#261](https://github.com/s3ntin3l8/mullion-session-manager/issues/261)) ([d4ca331](https://github.com/s3ntin3l8/mullion-session-manager/commit/d4ca331f50cf2cca5ceb9161a29d530f8d954d29))
* Claude Code hook integration + agent hook adapter framework ([#257](https://github.com/s3ntin3l8/mullion-session-manager/issues/257)) ([6f81ad6](https://github.com/s3ntin3l8/mullion-session-manager/commit/6f81ad65741f3a316c6a36b7f20d33b72f443f79))
* Codex hook integration ([#260](https://github.com/s3ntin3l8/mullion-session-manager/issues/260)) ([240bc8b](https://github.com/s3ntin3l8/mullion-session-manager/commit/240bc8ba007d84a4ff93d0c6588fb1c52bb8c0a8))
* desktop notifications via Browser Notification API ([#170](https://github.com/s3ntin3l8/mullion-session-manager/issues/170)) ([#240](https://github.com/s3ntin3l8/mullion-session-manager/issues/240)) ([561b9c1](https://github.com/s3ntin3l8/mullion-session-manager/commit/561b9c14d47565ed31372528e0b4144d11e1691d))
* file-change events in the sidebar ([#263](https://github.com/s3ntin3l8/mullion-session-manager/issues/263)) ([65b99f3](https://github.com/s3ntin3l8/mullion-session-manager/commit/65b99f32cb6704a0bd46ce5e6f97a86d61e32068))
* hook JSON protocol and validation ([#255](https://github.com/s3ntin3l8/mullion-session-manager/issues/255)) ([96e421f](https://github.com/s3ntin3l8/mullion-session-manager/commit/96e421f06c9e7a79faab691521c608df9bbbf43f))
* Kanban board view ([#211](https://github.com/s3ntin3l8/mullion-session-manager/issues/211)) ([#242](https://github.com/s3ntin3l8/mullion-session-manager/issues/242)) ([b50293c](https://github.com/s3ntin3l8/mullion-session-manager/commit/b50293c5131032843375dc3a6b8f6dd13b941cd6))
* minimal review gate ([#178](https://github.com/s3ntin3l8/mullion-session-manager/issues/178)) ([#265](https://github.com/s3ntin3l8/mullion-session-manager/issues/265)) ([ee526e3](https://github.com/s3ntin3l8/mullion-session-manager/commit/ee526e300a6260edf2bbe16edb3a4c0cf9165345))
* notification event model ([#166](https://github.com/s3ntin3l8/mullion-session-manager/issues/166)) ([#234](https://github.com/s3ntin3l8/mullion-session-manager/issues/234)) ([2dae69b](https://github.com/s3ntin3l8/mullion-session-manager/commit/2dae69b472c3bb923437598f8a096e10eefb889d))
* OpenCode hook integration (plugin adapter) ([#258](https://github.com/s3ntin3l8/mullion-session-manager/issues/258)) ([00add92](https://github.com/s3ntin3l8/mullion-session-manager/commit/00add92142e86a11b70a266dc117a89d854305ba))
* per-PR CI/CD status for remote-hosted projects ([#222](https://github.com/s3ntin3l8/mullion-session-manager/issues/222)) ([#244](https://github.com/s3ntin3l8/mullion-session-manager/issues/244)) ([a4d10e7](https://github.com/s3ntin3l8/mullion-session-manager/commit/a4d10e73f86c3d3f79b428154ddbf2011f265ff6))
* per-PR CI/CD status with server-side polling ([#102](https://github.com/s3ntin3l8/mullion-session-manager/issues/102)) ([#223](https://github.com/s3ntin3l8/mullion-session-manager/issues/223)) ([1fda65d](https://github.com/s3ntin3l8/mullion-session-manager/commit/1fda65d5fc2a8c8c049609553d1717de2daea174))
* per-session status line in sidebar ([#167](https://github.com/s3ntin3l8/mullion-session-manager/issues/167)) ([#236](https://github.com/s3ntin3l8/mullion-session-manager/issues/236)) ([b2c8c09](https://github.com/s3ntin3l8/mullion-session-manager/commit/b2c8c0964b3e8a5ccf0671b1b3d59bbbbb4bdb20))
* route hook messages into the notification event model ([#256](https://github.com/s3ntin3l8/mullion-session-manager/issues/256)) ([2c60184](https://github.com/s3ntin3l8/mullion-session-manager/commit/2c60184c4a19b25a3663ab90755ea584c4edb377))
* session tab notification badges + attention visuals ([#168](https://github.com/s3ntin3l8/mullion-session-manager/issues/168), [#98](https://github.com/s3ntin3l8/mullion-session-manager/issues/98)) ([#237](https://github.com/s3ntin3l8/mullion-session-manager/issues/237)) ([9f6cf4c](https://github.com/s3ntin3l8/mullion-session-manager/commit/9f6cf4cd6c4fb7fa1433e911446a0dcafbdcb7d2))
* session timeline panel ([#212](https://github.com/s3ntin3l8/mullion-session-manager/issues/212)) ([#266](https://github.com/s3ntin3l8/mullion-session-manager/issues/266)) ([85f1220](https://github.com/s3ntin3l8/mullion-session-manager/commit/85f12209f293252c395634123aaea05fbc42b9a0))
* sidebar session row redesign ([#202](https://github.com/s3ntin3l8/mullion-session-manager/issues/202)) ([#241](https://github.com/s3ntin3l8/mullion-session-manager/issues/241)) ([8347d49](https://github.com/s3ntin3l8/mullion-session-manager/commit/8347d49428f9ff8f2e3d8c3c552025e5b7649f7e))
* upgrade notification panel to event feed ([#169](https://github.com/s3ntin3l8/mullion-session-manager/issues/169)) ([#239](https://github.com/s3ntin3l8/mullion-session-manager/issues/239)) ([47dc424](https://github.com/s3ntin3l8/mullion-session-manager/commit/47dc4245012ebbd6b6a1eabc2f7e905be620cd13))


### Bug Fixes

* attention-clear heuristics + detection improvements ([#171](https://github.com/s3ntin3l8/mullion-session-manager/issues/171), [#98](https://github.com/s3ntin3l8/mullion-session-manager/issues/98)) ([#235](https://github.com/s3ntin3l8/mullion-session-manager/issues/235)) ([2faedad](https://github.com/s3ntin3l8/mullion-session-manager/commit/2faedad34434d0f7dc519d7207409ef21e6210cc))
* modal overlays constrained to sidebar ([#201](https://github.com/s3ntin3l8/mullion-session-manager/issues/201)) ([#238](https://github.com/s3ntin3l8/mullion-session-manager/issues/238)) ([09047e9](https://github.com/s3ntin3l8/mullion-session-manager/commit/09047e958331ef5ce6a98b90090f5b56ca0d597b))
* pre-fill project root in create modal and mkdir project dir on create/edit ([#243](https://github.com/s3ntin3l8/mullion-session-manager/issues/243)) ([20a8bff](https://github.com/s3ntin3l8/mullion-session-manager/commit/20a8bff995209a29103b2aa07d72de312614c97e))

## [0.2.0](https://github.com/s3ntin3l8/mullion-session-manager/compare/v0.1.13...v0.2.0) (2026-07-22)


### ⚠ BREAKING CHANGES

* every TESSERA_* environment variable is renamed to MULLION_* (TESSERA_ROLE, TESSERA_SESSION_SECRET, TESSERA_AGENT_TOKEN, TESSERA_AUTH_TOKEN, TESSERA_OIDC_ISSUER, TESSERA_OIDC_CLIENT_ID, TESSERA_OIDC_CLIENT_SECRET, TESSERA_OIDC_REDIRECT_URI, TESSERA_HOME, TESSERA_UPDATE_REPO). Any deployed host must update its .env to the new names before upgrading, or the app silently falls back to defaults (role=primary, all secrets empty) rather than failing to boot. The release tarball asset name also changed (tessera-*.tgz -> mullion-*.tgz); a host on its bundled (pre-rename) self-update.sh will fail one self-update cycle at the transition release — re-run deploy/install.sh manually for that release instead.

### Features

* rename Tessera to Mullion ([#208](https://github.com/s3ntin3l8/mullion-session-manager/issues/208)) ([f6c437b](https://github.com/s3ntin3l8/mullion-session-manager/commit/f6c437b8cbed5c37c3906f957b176b8731ed0d24))

## [0.1.13](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.12...v0.1.13) (2026-07-22)


### Features

* batch git-status endpoint to avoid per-project rate limiting ([#203](https://github.com/s3ntin3l8/tessera-session-manager/issues/203)) ([29a02ce](https://github.com/s3ntin3l8/tessera-session-manager/commit/29a02ce72fc2fcdb618b0efecc0f179dc4eb89b7))


### Bug Fixes

* honor OSC 52 clipboard writes from terminal programs ([#206](https://github.com/s3ntin3l8/tessera-session-manager/issues/206)) ([cc6d492](https://github.com/s3ntin3l8/tessera-session-manager/commit/cc6d4928fa3b090b00d5883bc356eb49bc335dc8))
* recognize alt-screen/mouse-mode escape sequences split across PTY reads ([#207](https://github.com/s3ntin3l8/tessera-session-manager/issues/207)) ([979b3b0](https://github.com/s3ntin3l8/tessera-session-manager/commit/979b3b0f382ce7ddf5aafb38cbb2fbcf56b4cf13))
* sanitize leaked GIT_* env vars in git-invoking code and tests ([#205](https://github.com/s3ntin3l8/tessera-session-manager/issues/205)) ([8d03d73](https://github.com/s3ntin3l8/tessera-session-manager/commit/8d03d733ba9be030c468ede06fe52e9754ddcbdf))

## [0.1.12](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.11...v0.1.12) (2026-07-22)


### Features

* show local branches and worktrees in the git panel ([#165](https://github.com/s3ntin3l8/tessera-session-manager/issues/165)) ([6a1ed55](https://github.com/s3ntin3l8/tessera-session-manager/commit/6a1ed552651237a6f1ae9e6927ca605090f3d95f))


### Bug Fixes

* distinguish transient git-status failures from durable non-repo ([#164](https://github.com/s3ntin3l8/tessera-session-manager/issues/164)) ([cc0b016](https://github.com/s3ntin3l8/tessera-session-manager/commit/cc0b016212bd72c74e2059500e3780bb64e21f13))

## [0.1.11](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.10...v0.1.11) (2026-07-22)


### Bug Fixes

* don't cache null git-status results, preventing transient failure amplification ([#160](https://github.com/s3ntin3l8/tessera-session-manager/issues/160)) ([9658adb](https://github.com/s3ntin3l8/tessera-session-manager/commit/9658adb3f2a956a2162ee39e037db86129b31a83))

## [0.1.10](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.9...v0.1.10) (2026-07-22)


### Bug Fixes

* restore mouse-tracking mode on scrollback replay ([#158](https://github.com/s3ntin3l8/tessera-session-manager/issues/158)) ([5ac1707](https://github.com/s3ntin3l8/tessera-session-manager/commit/5ac17075024d881c69326d04df5d24d1ee88bbe9))

## [0.1.9](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.8...v0.1.9) (2026-07-22)


### Features

* git status panel, sidebar badges, and branch labels ([#149](https://github.com/s3ntin3l8/tessera-session-manager/issues/149)) ([be889b3](https://github.com/s3ntin3l8/tessera-session-manager/commit/be889b390fde19435f8a96bf90679650ac493eb1))
* git worktree mode for isolated parallel sessions ([#152](https://github.com/s3ntin3l8/tessera-session-manager/issues/152)) ([7588085](https://github.com/s3ntin3l8/tessera-session-manager/commit/7588085da363b4927e455aa5dba6e649fb12c094))
* make sidebar size customizable via drag-to-resize ([#147](https://github.com/s3ntin3l8/tessera-session-manager/issues/147)) ([988b441](https://github.com/s3ntin3l8/tessera-session-manager/commit/988b441940d39d7e5ed5260e9ac01f76b096d1a1))
* saved URLs per project — quick-access bookmarks in the built-in browser ([#109](https://github.com/s3ntin3l8/tessera-session-manager/issues/109)) ([#153](https://github.com/s3ntin3l8/tessera-session-manager/issues/153)) ([ce207d1](https://github.com/s3ntin3l8/tessera-session-manager/commit/ce207d1d7d3ed892997a86eee000c1cd1963ff26))
* sidebar shows OSC title with agent logo, tooltip on hover ([#148](https://github.com/s3ntin3l8/tessera-session-manager/issues/148)) ([ac81827](https://github.com/s3ntin3l8/tessera-session-manager/commit/ac81827a48596092b793699a9262f0b2f1288188))


### Bug Fixes

* bind vite dev server to 0.0.0.0 instead of localhost (avoids ipv6-only binding) ([#154](https://github.com/s3ntin3l8/tessera-session-manager/issues/154)) ([2948081](https://github.com/s3ntin3l8/tessera-session-manager/commit/2948081f50b5e3685dab4d19cdb9914f9fe18221))
* dock first panel, fix drag-to-pane, theme-align floating chrome ([#121](https://github.com/s3ntin3l8/tessera-session-manager/issues/121)) ([#145](https://github.com/s3ntin3l8/tessera-session-manager/issues/145)) ([dd30ce5](https://github.com/s3ntin3l8/tessera-session-manager/commit/dd30ce5c69b947ead76b9972340afa9e7f3f0006))

## [0.1.8](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.7...v0.1.8) (2026-07-21)


### Features

* add agent icons to settings/sidebar/tabs and toggleable agent visibility ([#86](https://github.com/s3ntin3l8/tessera-session-manager/issues/86)) ([#143](https://github.com/s3ntin3l8/tessera-session-manager/issues/143)) ([989457a](https://github.com/s3ntin3l8/tessera-session-manager/commit/989457a3a9d79a7928775ca92008f50c74adb4f6))
* add configurable pane padding around terminal content ([#91](https://github.com/s3ntin3l8/tessera-session-manager/issues/91)) ([#128](https://github.com/s3ntin3l8/tessera-session-manager/issues/128)) ([3855a36](https://github.com/s3ntin3l8/tessera-session-manager/commit/3855a3631ac43951ca41475d873566f895aba32f))
* surface update notifications on main screen ([#84](https://github.com/s3ntin3l8/tessera-session-manager/issues/84)) ([#144](https://github.com/s3ntin3l8/tessera-session-manager/issues/144)) ([2c711b2](https://github.com/s3ntin3l8/tessera-session-manager/commit/2c711b2675010d9cd5a3f86774342e8953071d12))


### Bug Fixes

* answer OSC 10/11/12 color queries and advertise truecolor ([#91](https://github.com/s3ntin3l8/tessera-session-manager/issues/91)) ([#125](https://github.com/s3ntin3l8/tessera-session-manager/issues/125)) ([f5207ae](https://github.com/s3ntin3l8/tessera-session-manager/commit/f5207aeda9eb0323ae2bc0d35d0c4f354267d13a))
* compress narrow multi-tab dockview groups instead of scrolling ([#136](https://github.com/s3ntin3l8/tessera-session-manager/issues/136)) ([5fd4114](https://github.com/s3ntin3l8/tessera-session-manager/commit/5fd41142df0283b7e588ffeffc3fc129eee58141))
* darken bright ANSI colors and resolve brightWhite to fg in light mode ([#131](https://github.com/s3ntin3l8/tessera-session-manager/issues/131)) ([9330563](https://github.com/s3ntin3l8/tessera-session-manager/commit/933056318c9e02dc248157468e2df8090ba1ee31))
* fall back to DOM renderer on WebGL context loss ([#135](https://github.com/s3ntin3l8/tessera-session-manager/issues/135)) ([fe3b6ab](https://github.com/s3ntin3l8/tessera-session-manager/commit/fe3b6abb3864fa82bb4db6a9c7b1e504aaa25a23))
* force full terminal repaint when a new panel is added ([#124](https://github.com/s3ntin3l8/tessera-session-manager/issues/124)) ([3b65ca6](https://github.com/s3ntin3l8/tessera-session-manager/commit/3b65ca6ac53c5d9bc0628053c94b4d6bcf09c58a))
* guard auto-review job from dependabot-triggered runs ([#141](https://github.com/s3ntin3l8/tessera-session-manager/issues/141)) ([96ab114](https://github.com/s3ntin3l8/tessera-session-manager/commit/96ab11445f322359737bc17337fa2d4d474a37eb))
* make dockview panel chrome follow the active terminal color scheme ([#133](https://github.com/s3ntin3l8/tessera-session-manager/issues/133)) ([3ea586b](https://github.com/s3ntin3l8/tessera-session-manager/commit/3ea586ba2e006aeb02a8bb282c74466c684d2ab9))
* notify opencode of theme changes via DEC 997 sequence ([#127](https://github.com/s3ntin3l8/tessera-session-manager/issues/127)) ([35b500a](https://github.com/s3ntin3l8/tessera-session-manager/commit/35b500a971afe27b3948a246929a324dac1fbb2c))
* pin shell-quote to patched 1.9.0+ via npm override ([#138](https://github.com/s3ntin3l8/tessera-session-manager/issues/138)) ([50a0bd1](https://github.com/s3ntin3l8/tessera-session-manager/commit/50a0bd14cb3aa5b1bc7d56052927f7cc000eec81))
* serialize nudgeRedraw() cycles to close a scrollback-suppression race ([#129](https://github.com/s3ntin3l8/tessera-session-manager/issues/129)) ([63354e4](https://github.com/s3ntin3l8/tessera-session-manager/commit/63354e489f86165f51147291d1462a43359f8bba))
* shrink toolbar-lead and drop divider when sidebar collapsed ([#90](https://github.com/s3ntin3l8/tessera-session-manager/issues/90)) ([#142](https://github.com/s3ntin3l8/tessera-session-manager/issues/142)) ([df59b12](https://github.com/s3ntin3l8/tessera-session-manager/commit/df59b12ec3c897d76c4bd00e1bddefad9e0f889b))
* stop treating keystroke echo as activity (partial [#97](https://github.com/s3ntin3l8/tessera-session-manager/issues/97)) ([#140](https://github.com/s3ntin3l8/tessera-session-manager/issues/140)) ([8f1352f](https://github.com/s3ntin3l8/tessera-session-manager/commit/8f1352f3ec4ea266cf91ad3539ac735f090f7542))
* use GitHub releases list endpoint and show check staleness ([#130](https://github.com/s3ntin3l8/tessera-session-manager/issues/130)) ([1df99e9](https://github.com/s3ntin3l8/tessera-session-manager/commit/1df99e9852b4d7bb98cfd326cebae30c015dcbf4))
* vertically align split-right/split-down buttons with tab close/overflow buttons ([#139](https://github.com/s3ntin3l8/tessera-session-manager/issues/139)) ([a29f6f6](https://github.com/s3ntin3l8/tessera-session-manager/commit/a29f6f6eb300abe453bb80a6c4a3c330d6457fb3))

## [0.1.7](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.6...v0.1.7) (2026-07-20)


### Features

* floating peek for cross-workspace sessions + sidebar drag-to-dock ([#78](https://github.com/s3ntin3l8/tessera-session-manager/issues/78)) ([48bf185](https://github.com/s3ntin3l8/tessera-session-manager/commit/48bf18534053646fb8f39f32378c6dd9dca48fb3))
* paste/attach images into terminal sessions ([#106](https://github.com/s3ntin3l8/tessera-session-manager/issues/106)) ([59e28ed](https://github.com/s3ntin3l8/tessera-session-manager/commit/59e28eda1b937808fd8205a3d94b1ca8ff7c851f))


### Bug Fixes

* block script-executing iframe schemes and harden log sanitization ([#111](https://github.com/s3ntin3l8/tessera-session-manager/issues/111)) ([8edb9cf](https://github.com/s3ntin3l8/tessera-session-manager/commit/8edb9cf55d4c4f1149e80a7b1fe2c92dbfb16a94))
* bypass update-check cache on manual re-check, reduce TTL to 1h ([#62](https://github.com/s3ntin3l8/tessera-session-manager/issues/62)) ([ca0e581](https://github.com/s3ntin3l8/tessera-session-manager/commit/ca0e5810093b0f2631e87358f115d447ba9ee075))
* correct terminal status detection false positives ([#74](https://github.com/s3ntin3l8/tessera-session-manager/issues/74)) ([74f4028](https://github.com/s3ntin3l8/tessera-session-manager/commit/74f402815e9d1d22dc3a214bb1797878a06ec4ad))
* default DiscoverProjects panel to collapsed state ([#116](https://github.com/s3ntin3l8/tessera-session-manager/issues/116)) ([7d051fa](https://github.com/s3ntin3l8/tessera-session-manager/commit/7d051fa2f2170bfa920c6dd5e60501299434fe27))
* deterministic terminal scrollback replay and stop nudge-repaint eviction ([#92](https://github.com/s3ntin3l8/tessera-session-manager/issues/92)) ([0837f89](https://github.com/s3ntin3l8/tessera-session-manager/commit/0837f89cf11270f5cef6e6619d3a9d2b92b4803b))
* force terminal repaint on reattach to a live session ([#65](https://github.com/s3ntin3l8/tessera-session-manager/issues/65)) ([5d5a90b](https://github.com/s3ntin3l8/tessera-session-manager/commit/5d5a90b887bee4697d22c7b2b3327a42e02d639d))
* hide xterm.js's empty legacy scrollbar overlay ([#117](https://github.com/s3ntin3l8/tessera-session-manager/issues/117)) ([8603db2](https://github.com/s3ntin3l8/tessera-session-manager/commit/8603db29991d7319019eaa11e797920ff39a4240))
* isolate terminal sessions and dev boot from inherited Tessera env ([#77](https://github.com/s3ntin3l8/tessera-session-manager/issues/77)) ([3e56c4c](https://github.com/s3ntin3l8/tessera-session-manager/commit/3e56c4c9c228beb9cbab4aa01dc275521238257a))
* isolate test env from dev shell variable leakage ([#82](https://github.com/s3ntin3l8/tessera-session-manager/issues/82)) ([eae15bf](https://github.com/s3ntin3l8/tessera-session-manager/commit/eae15bfa93661bfe28d82c830fdf0944496081ba))
* NODE_ENV leak breaking frontend vitest + inert pre-commit/pre-push hooks ([#115](https://github.com/s3ntin3l8/tessera-session-manager/issues/115)) ([c26c00d](https://github.com/s3ntin3l8/tessera-session-manager/commit/c26c00d8c19a69f30de05a64fd5e0541a957902a))
* prevent killed session panels from reappearing after workspace switch ([#81](https://github.com/s3ntin3l8/tessera-session-manager/issues/81)) ([d0fde53](https://github.com/s3ntin3l8/tessera-session-manager/commit/d0fde538100b05149fea6d502cf82f70e47953b7))
* push OSC color sequences on theme toggle for terminal-aware CLI tools ([#80](https://github.com/s3ntin3l8/tessera-session-manager/issues/80)) ([6b182ca](https://github.com/s3ntin3l8/tessera-session-manager/commit/6b182ca5098b2e7d50bdff2e1d366c2d57db18cd))
* restore Vite dev Fast-Refresh preamble under leaked NODE_ENV ([#105](https://github.com/s3ntin3l8/tessera-session-manager/issues/105)) ([#118](https://github.com/s3ntin3l8/tessera-session-manager/issues/118)) ([b0802f4](https://github.com/s3ntin3l8/tessera-session-manager/commit/b0802f4c7719f84b9ce4087bf7337fa671e36011))
* settings scheme preview reflects active theme ([#79](https://github.com/s3ntin3l8/tessera-session-manager/issues/79)) ([c34f80b](https://github.com/s3ntin3l8/tessera-session-manager/commit/c34f80baca57c622e55f7f86f0c2a2e75ad322e6))
* show remove button for exited sessions in sidebar ([#63](https://github.com/s3ntin3l8/tessera-session-manager/issues/63)) ([3d43964](https://github.com/s3ntin3l8/tessera-session-manager/commit/3d4396487e9bd9d8811f270afd256d74e94f845c))
* track running program in tab title via xterm onTitleChange ([#75](https://github.com/s3ntin3l8/tessera-session-manager/issues/75)) ([c579ad3](https://github.com/s3ntin3l8/tessera-session-manager/commit/c579ad3c1cd5320f641ac0e842c4e430a08bcb3b))
* update local workspaces state after saveWorkspaceLayout ([#113](https://github.com/s3ntin3l8/tessera-session-manager/issues/113)) ([05ab8ac](https://github.com/s3ntin3l8/tessera-session-manager/commit/05ab8ac3e19bd8a3927a109727bc3ed43593644d))

## [0.1.6](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.5...v0.1.6) (2026-07-20)


### Features

* native OIDC login ([#30](https://github.com/s3ntin3l8/tessera-session-manager/issues/30)) sharing Phase 1's session cookie ([#59](https://github.com/s3ntin3l8/tessera-session-manager/issues/59)) ([9595c4c](https://github.com/s3ntin3l8/tessera-session-manager/commit/9595c4cc8490ebaf71a2b6d3d75aa57f489be87e))
* optional in-process auth — shared-token gate + session cookie ([#19](https://github.com/s3ntin3l8/tessera-session-manager/issues/19)) ([#57](https://github.com/s3ntin3l8/tessera-session-manager/issues/57)) ([df376b8](https://github.com/s3ntin3l8/tessera-session-manager/commit/df376b899814f1203063d3dc6fdbf2f2a0339fc2))


### Bug Fixes

* sync terminal color scheme with app theme on toggle ([c108502](https://github.com/s3ntin3l8/tessera-session-manager/commit/c1085026c103d37321e59700827438c7259c5425))

## [0.1.5](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.4...v0.1.5) (2026-07-19)


### Features

* add agent internal API for multi-host sessions (issue [#26](https://github.com/s3ntin3l8/tessera-session-manager/issues/26), phase 2/N) ([#33](https://github.com/s3ntin3l8/tessera-session-manager/issues/33)) ([cecfb13](https://github.com/s3ntin3l8/tessera-session-manager/commit/cecfb13f40d7e428a027ba0d0f75bac82773ea55))
* add CI/CD Actions workflow status (issue [#27](https://github.com/s3ntin3l8/tessera-session-manager/issues/27), phase 5/N) ([#42](https://github.com/s3ntin3l8/tessera-session-manager/issues/42)) ([c185c6b](https://github.com/s3ntin3l8/tessera-session-manager/commit/c185c6b63fdb31f180aca21281f83975a537e4c9))
* add frontend host management for multi-host sessions ([#35](https://github.com/s3ntin3l8/tessera-session-manager/issues/35)) ([0bea94f](https://github.com/s3ntin3l8/tessera-session-manager/commit/0bea94f851f572689d9bf687051b5ea34f2cfc72))
* add GitHub Dock widget, panel, and + menu entry (issue [#27](https://github.com/s3ntin3l8/tessera-session-manager/issues/27), phase 3/N) ([#40](https://github.com/s3ntin3l8/tessera-session-manager/issues/40)) ([6bbd10e](https://github.com/s3ntin3l8/tessera-session-manager/commit/6bbd10e74c820ae8c7d583ae591cf6a0d2600655))
* add GitHub integration credential storage + Settings UI (issue [#27](https://github.com/s3ntin3l8/tessera-session-manager/issues/27), phase 1/N) ([#38](https://github.com/s3ntin3l8/tessera-session-manager/issues/38)) ([b2eb833](https://github.com/s3ntin3l8/tessera-session-manager/commit/b2eb83374c67ba302b56725b8b03b2492b19b2da))
* add GitHub OAuth device flow (issue [#27](https://github.com/s3ntin3l8/tessera-session-manager/issues/27), phase 4/N) ([#41](https://github.com/s3ntin3l8/tessera-session-manager/issues/41)) ([96bab0a](https://github.com/s3ntin3l8/tessera-session-manager/commit/96bab0aa877e21d9b1c213a8ee616ebffd8b34f4))
* add multi-host role scaffolding for sessions (issue [#26](https://github.com/s3ntin3l8/tessera-session-manager/issues/26), phase 1/N) ([d79e253](https://github.com/s3ntin3l8/tessera-session-manager/commit/d79e253dde5dab8f3f336a6a945cfb038d9fc2df))
* add owner/repo derivation + per-project GitHub status API (issue [#27](https://github.com/s3ntin3l8/tessera-session-manager/issues/27), phase 2/N) ([#39](https://github.com/s3ntin3l8/tessera-session-manager/issues/39)) ([5d1d191](https://github.com/s3ntin3l8/tessera-session-manager/commit/5d1d191a4bae944ca6edfb304c557f90de5568ef))
* add primary-side host routing/proxy for multi-host sessions (issue [#26](https://github.com/s3ntin3l8/tessera-session-manager/issues/26), phase 3/N) ([#34](https://github.com/s3ntin3l8/tessera-session-manager/issues/34)) ([5dfc263](https://github.com/s3ntin3l8/tessera-session-manager/commit/5dfc2634b0259ab1cbb7af5aae8298dfbddf0774))
* browser pane panel, triggers, dev-URL config UI (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 4/N) ([#46](https://github.com/s3ntin3l8/tessera-session-manager/issues/46)) ([a5a164b](https://github.com/s3ntin3l8/tessera-session-manager/commit/a5a164bc2ae5f588c26b5833c0a61f28d8e225be))
* dev-server port auto-discovery (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 7/N) ([#49](https://github.com/s3ntin3l8/tessera-session-manager/issues/49)) ([f1a2544](https://github.com/s3ntin3l8/tessera-session-manager/commit/f1a2544111bb685aab974f1aa070e6ab843a45c1))
* direct-embed browser pane fallback when PREVIEW_BASE_HOST is unset ([#52](https://github.com/s3ntin3l8/tessera-session-manager/issues/52)) ([9ec27b7](https://github.com/s3ntin3l8/tessera-session-manager/commit/9ec27b72132f2703ea1a4ef2a5275c38e31fb240))
* external-URL previews with SSRF guards (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 5/N) ([#47](https://github.com/s3ntin3l8/tessera-session-manager/issues/47)) ([22d4029](https://github.com/s3ntin3l8/tessera-session-manager/commit/22d40290743fdcd3ec041b86668a8533a48a0b1d))
* HMR websocket proxying for browser panes (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 3/N) ([#45](https://github.com/s3ntin3l8/tessera-session-manager/issues/45)) ([92d0c73](https://github.com/s3ntin3l8/tessera-session-manager/commit/92d0c73d38e7dee1f9c87d92e74d942ff0d01ad2))
* multi-host two-hop preview + wildcard deploy templates (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 6/N) ([#48](https://github.com/s3ntin3l8/tessera-session-manager/issues/48)) ([70dbeef](https://github.com/s3ntin3l8/tessera-session-manager/commit/70dbeef525d848cc9220f5a063d0e2b7f2bd88cf))
* preview config, slug registry, base-host wiring (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 1/N) ([#43](https://github.com/s3ntin3l8/tessera-session-manager/issues/43)) ([5960d8b](https://github.com/s3ntin3l8/tessera-session-manager/commit/5960d8b407b5ea1b6ab8d7d1492c159b7a35cf97))
* resizeable, per-workspace split-column dock ([#53](https://github.com/s3ntin3l8/tessera-session-manager/issues/53)) ([f8a9fcd](https://github.com/s3ntin3l8/tessera-session-manager/commit/f8a9fcdc6e8752efce479007c99fb88ed4667718))
* subdomain HTTP reverse proxy for local dev servers (issue [#28](https://github.com/s3ntin3l8/tessera-session-manager/issues/28), phase 2/N) ([#44](https://github.com/s3ntin3l8/tessera-session-manager/issues/44)) ([346136e](https://github.com/s3ntin3l8/tessera-session-manager/commit/346136e0d3994e79274d5ffd3ac70ff69d83a9e0))
* versioned-release prod deploy + in-app auto-update ([#54](https://github.com/s3ntin3l8/tessera-session-manager/issues/54)) ([9886e2d](https://github.com/s3ntin3l8/tessera-session-manager/commit/9886e2de7f49da0a0fd7e341548c5fb6e97951da))

## [0.1.4](https://github.com/s3ntin3l8/tessera-session-manager/compare/v0.1.3...v0.1.4) (2026-07-17)


### Features

* brand as Tessera ([79d1251](https://github.com/s3ntin3l8/tessera-session-manager/commit/79d125111244f3981cedc49dcaa14e5a82a7f19c))
* **ci:** add Claude Code GitHub Workflow ([#16](https://github.com/s3ntin3l8/tessera-session-manager/issues/16)) ([8f9479e](https://github.com/s3ntin3l8/tessera-session-manager/commit/8f9479ed8f0fabbe01a82b9f652b7d323d906248))
* **ci:** add on-demand [@mention](https://github.com/mention) review alongside auto-review ([#15](https://github.com/s3ntin3l8/tessera-session-manager/issues/15)) ([ef78d1e](https://github.com/s3ntin3l8/tessera-session-manager/commit/ef78d1e5ac33496ab123b3fed777e1ac64308744))
* **ci:** auto-review PRs with Hermes bot ([#12](https://github.com/s3ntin3l8/tessera-session-manager/issues/12)) ([28ebf6e](https://github.com/s3ntin3l8/tessera-session-manager/commit/28ebf6ea8f3ca31c4d748d976c232ea26d8f09ae))
* make the toolbar notification bell interactive ([#20](https://github.com/s3ntin3l8/tessera-session-manager/issues/20)) ([b544f01](https://github.com/s3ntin3l8/tessera-session-manager/commit/b544f017d672d30ff32967393341b8d3d98fb684))
* restore quick trash/rename actions and tidy the projects tree ([#25](https://github.com/s3ntin3l8/tessera-session-manager/issues/25)) ([eaf4eb5](https://github.com/s3ntin3l8/tessera-session-manager/commit/eaf4eb5bad89221c9a5d1e3dac95364610d53cff))
* rework settings page with server-persisted preferences ([#13](https://github.com/s3ntin3l8/tessera-session-manager/issues/13)) ([a1b4ed6](https://github.com/s3ntin3l8/tessera-session-manager/commit/a1b4ed688832f5d471bb6241eb30fccf90543d8b))


### Bug Fixes

* **ci:** auto-review only on PR open, not every push ([#17](https://github.com/s3ntin3l8/tessera-session-manager/issues/17)) ([e74a968](https://github.com/s3ntin3l8/tessera-session-manager/commit/e74a968097f23f0786e29b1f0414638a77dbb5ef))
* **ci:** correct claude_args flag name (--allowedTools) ([#18](https://github.com/s3ntin3l8/tessera-session-manager/issues/18)) ([fc98bab](https://github.com/s3ntin3l8/tessera-session-manager/commit/fc98bab2382caf54a6e46a7c20e0edf33d9d0544))
* **ci:** restrict Hermes on-demand review to trusted commenters ([#21](https://github.com/s3ntin3l8/tessera-session-manager/issues/21)) ([7e65308](https://github.com/s3ntin3l8/tessera-session-manager/commit/7e65308c1b3f64ed750597fdd2a5f766d499e2cb))

## [0.1.3](https://github.com/s3ntin3l8/claude-remote-session/compare/v0.1.2...v0.1.3) (2026-07-16)


### Features

* add pi coding agent support with official logo ([bdd2350](https://github.com/s3ntin3l8/claude-remote-session/commit/bdd235045a8b90719c8ce73c993d38518ef1dab6))
* backend support for the UI redesign (server-info, project edit, group color) ([b37a4ce](https://github.com/s3ntin3l8/claude-remote-session/commit/b37a4ceba2cfbf89148111c5c9b16f0825ad41aa))
* design tokens/theming + API/store plumbing for the UI redesign ([15948c3](https://github.com/s3ntin3l8/claude-remote-session/commit/15948c3e22fc9202985c6c0295e9ef5b4bcee862))
* frontend redesign foundation — fonts, icons, vitest, reorder logic ([13b0eda](https://github.com/s3ntin3l8/claude-remote-session/commit/13b0eda402affceb729aee12c85530df02c40d66))
* inline "New workspace" input in place of the button ([cf07656](https://github.com/s3ntin3l8/claude-remote-session/commit/cf0765671c74c7fd06a5b44b5e31f8e000ac5b65))
* pane chrome, split actions, connection/failure states, app wiring ([8c15dd0](https://github.com/s3ntin3l8/claude-remote-session/commit/8c15dd053c0825c07f0b33e974c3f71927f70c56))
* show official CLI logos in the session launcher ([0da413f](https://github.com/s3ntin3l8/claude-remote-session/commit/0da413fbc8c66f8cf68443123ae6e5b492425445))
* sidebar redesign — groups, status badges, discovery, dock, drag-and-drop ([5de60e5](https://github.com/s3ntin3l8/claude-remote-session/commit/5de60e59489db0f25a2e9ed9b68c4021124a1bba))
* toolbar, settings, command palette, and shared modal components ([2f81f4c](https://github.com/s3ntin3l8/claude-remote-session/commit/2f81f4ccb676da0e199952aa752d230cb3c70780))


### Bug Fixes

* batch of small UX/correctness fixes across sidebar, sessions, theming ([be14879](https://github.com/s3ntin3l8/claude-remote-session/commit/be14879cae0fb39653434cd81f7aba41adfaa7a9))
* workspace drag-to-reorder cancelling instantly for ungrouped items ([3e73061](https://github.com/s3ntin3l8/claude-remote-session/commit/3e730618f78f5fb077ccf96a4403e7ce60630f9a))

## [0.1.2](https://github.com/s3ntin3l8/claude-remote-session/compare/v0.1.1...v0.1.2) (2026-07-12)


### Features

* retroactive changelog entry for discovery/launchers/groups/dock/status plumbing ([bf2eb58](https://github.com/s3ntin3l8/claude-remote-session/commit/bf2eb5870c1d84f4a60b0f14b32dabea63b891cc))


### Bug Fixes

* correct invalid identify tags in .pre-commit-config.yaml ([#3](https://github.com/s3ntin3l8/claude-remote-session/issues/3)) ([cc93c58](https://github.com/s3ntin3l8/claude-remote-session/commit/cc93c586b74199185632fc799dcdb066d5c07f76))

## [0.1.1](https://github.com/s3ntin3l8/claude-remote-session/compare/v0.1.0...v0.1.1) (2026-07-12)


### Features

* M1 vertical slice — dtach terminal bridge, verified GO ([554af52](https://github.com/s3ntin3l8/claude-remote-session/commit/554af5273c571def19f34c100ceb50267857a994))
* M2 multi-session backend — Drizzle registry + REST API, verified GO ([e9ec984](https://github.com/s3ntin3l8/claude-remote-session/commit/e9ec984d81fd2010a5c36bdf20ce12a5f01e07a1))
* M3 tiled frontend — Vite/React/dockview dashboard, verified GO ([b2d5540](https://github.com/s3ntin3l8/claude-remote-session/commit/b2d554022ad0a8a024b416646b5000e47e72632d))
* M4 deployment prep — Dockerfile fix, static serving, drafted deploy configs ([48427fc](https://github.com/s3ntin3l8/claude-remote-session/commit/48427fc9d7a3307ed808381943cbc997c5046d2f))
* M5 polish — reconnect/backpressure, key conflicts, mobile layout, coverage floor ([0199c5c](https://github.com/s3ntin3l8/claude-remote-session/commit/0199c5c497a1ffff0cdd791c98c7da774086209c))
* named workspaces — persistent, switchable dockview layouts (cmux gap [#1](https://github.com/s3ntin3l8/claude-remote-session/issues/1)) ([b9158f4](https://github.com/s3ntin3l8/claude-remote-session/commit/b9158f450abc96fe8e888bfb70144bbe84033705))


### Bug Fixes

* allowlist secrets: inherit false positives, enable strict detect-secrets ([fbf51b5](https://github.com/s3ntin3l8/claude-remote-session/commit/fbf51b5dd070831d168607499a5211268a58f512))
* attribute LICENSE copyright to Björn Hansen, not the s3ntin3l8 handle ([92039de](https://github.com/s3ntin3l8/claude-remote-session/commit/92039de19fa11b18cb7c5218746b8ec56a5325fc))
* emit raw json coverage report for Codecov ingestion ([3321b93](https://github.com/s3ntin3l8/claude-remote-session/commit/3321b935218dce4581ec50f3d30bfd21b2af5d64))
* override esbuild to 0.28.1 to close two moderate advisories ([0f0378f](https://github.com/s3ntin3l8/claude-remote-session/commit/0f0378f39116430c2ce1cce2f951017370be07d9))
* use mkdtempSync for test temp dirs, closing CodeQL alert [#1](https://github.com/s3ntin3l8/claude-remote-session/issues/1) ([efc5b62](https://github.com/s3ntin3l8/claude-remote-session/commit/efc5b62fbb10d40f0a1830555ffc0ecaaa6f0c04))

## Changelog

All notable changes to this project will be documented here by
[Release Please](https://github.com/googleapis/release-please), driven by
[Conventional Commits](https://www.conventionalcommits.org/).
