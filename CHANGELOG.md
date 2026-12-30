<!-- GSD Pi - Project changelog -->

# Changelog

All notable changes to GSD Pi are documented in this file.

This changelog starts from the `open-gsd/gsd-pi` ownership baseline. Earlier project history is intentionally excluded from the active changelog and documented in [Legacy Release History](./docs/archive/legacy-release-history.md).

## [Unreleased]

## [1.24.3] - 2026-12-29

### Fixed
- **session**: return the whole continued answer for /copy and RPC (#3578)
- **gsd**: show the recorded PID for stale workers on other hosts (#3581)
- **cli**: apply the --tools list in the terminal interface (#3576)
- **agent-core**: keep the current session when a switch fails (#3574)
- **cli**: apply the --tools list in RPC and MCP mode (#3572)
- **agent-core**: emit agent_settled after automatic work finishes (#3570)
- **mcp-server**: use the shared process check when cancelling by project (#3568)
- **agent-core**: continue cut text answers up to three times per request (#3566)
- **mcp-server**: use the shared project folder check in all tools (#3564)
- **agent-core**: normalize results from local tools (#3561)
- **onboarding**: save the selected web search provider (#3558)
- **gsd**: check a stored session process before stopping it (#3541)

## [1.24.2] - 2026-12-29

### Added
- **gsd**: report projection journal wedges in doctor + addon identity log (report-only split of #3283) (#3427)

### Fixed
- **gsd**: stop a command tree on Windows only while its shell runs (#3539)
- **native**: list child processes by start time on Windows (#3535)
- **gsd**: keep tool limits in print children and closed auto units (#3533)
- **setup**: stop offering Claude through Google Cloud without models (#3529)
- **gsd**: end the turn after three refusals of the same tool call (#3525)
- **loader**: restore installed extensions and Claude skills across session modes (#3523)
- **session**: preserve compaction boundary when branching omits usage (#3509)
- **gsd**: keep model routing on the requested provider (#3520)
- **copilot**: enforce canonical bounded snapshot parity (#3508)
- **vscode**: make history disclosures keyboard accessible (#3505)
- **tui**: close only the owning extension overlay (#3500)
- **tui**: make blocked status and health cues accessible (#3495)
- **subagent**: bind fanout usage and completion wakes to dispatch session (#3492)
- **cua**: fail closed on rejected cleanup and revoked consent (#3490)
- **activity**: retain valid stored runs when one lifecycle status is malformed (#3489)
- **tui**: preserve requested action text in attention details (#3487)
- **exec**: preserve full path when clipboard copying fails (#3486)
- **cmux**: prevent subagent dispatch after cancellation (#3485)
- **codex**: bound idle WebSocket and HTTP error body reads (#3483)
- **pi-coding-agent**: keep custom models when models.json cannot be read (#3519)
- **gsd**: repair three small losses since 1.23.0 (#3517)

### Fixed
- **setup**: stop offering Claude through Google Cloud (Anthropic Vertex), which has had no models since 1.24.0; a stored sign-in is kept but no longer counts as a working setup
- **native**: on Windows, list and end child processes by number and start time; stopping an agent or quitting could include processes that GSD did not start

## [1.24.1] - 2026-12-28

### Fixed
- **pi**: use listed commands for config values and check package refs (#3514)
- **gsd**: try listed fallbacks when a provider runs out of credit (#3513)
- **agent-modes**: print the answer when tool results follow it (#3511)
- **pi-ai**: keep Anthropic web search results and restore the session limit (#3507)
- **gsd**: finish an open plan change before comparing files (#3502)
- **pi-agent-core**: prevent schema overload after three turns of failing commands (#3494)
- **agent**: prevent repeated tool runs and false context retries (#3488)
- **gsd**: stop cycling through models after request rejections (#3481)
- **vault**: restore strict exact session resume binding (#3480)
- **tui**: restore authored prose measure in cached Markdown blocks (#3479)
- **subagent**: distinguish cmux cancellation from deadlines (#3478)
- **cmux-cua**: reject duplicate selectable native identities (#3477)
- **gsd**: distinguish hard billing quota from temporary throttling (#3476)
- **gsd**: recover roadmap checkboxes and flag unread slice entries (#3474)
- **pi-ai**: avoid blocking terminal Codex SSE cleanup (#3472)
- **native**: list the projection root from its start on every call (#3451)
- **gsd**: finish interrupted plan file changes when the journal is replayed (#3450)
- **gsd**: skip journal copies that were never published (#3449)
- **gsd**: keep the session read current after an answered question (#3462)
- **gsd**: offer only allowed tools and pause after repeated refusals (#3461)
- **gsd**: stop calling normal retries and pauses a stuck loop (#3458)
- **gsd**: keep database reads working after a WAL checkpoint (#3457)
- **gsd**: check reconciliation before clearing a wedge (#3456)
- **gsd**: run a stored milestone validation retry once (#3455)
- **gsd**: keep recovery on listed routes after a sign-in failure (#3454)
- **gsd**: give every auto-mode step the whole project rules (#3452)
- **install**: leave development packages out of installed copies (#3467)
- **pi**: list only real conflicts when staging a new Pi version (#3465)
- **deps**: update minimatch to 11 and remove unused glob (#3463)
- **gsd**: identify blocked recovery rows before approval (#3445)
- **gsd**: coordinate resource refreshes for sessions sharing a home (#3444)
- **gsd**: shorten safety backup paths for recovery and migration (#3469)

### Fixed
- Command values use the tools in `allowedCommandPrefixes` from global settings, or in `GSD_ALLOWED_COMMAND_PREFIXES`. Add your tool there. An empty list in the settings turns command values off. Put pipes into a script. Package refs use letters, digits and `._/@+-` and cannot start with a hyphen.

## [1.24.0] - 2026-12-28

### Breaking Changes
- **gsd**: validate worktree names before cleanup (#3345)

### Added
- **gsd**: add /gsd doctor rescue for a project with two plan layouts (#3370)
- **search**: add opt-in SpecStream web search (#3265)
- **pi**: upgrade to Pi 1.10.0 and honor saved CLI models (#3252)
- **context**: content-address memory reinjection; opt-in superseded_injections (#3202)
- **gsd**: add a read-only native attention overview
- **universal-config**: discover Codex MCP servers from TOML (#3188)
- **compaction**: cache-aware summarization requests (capability-gated cache breakpoints) (#3179)
- **context**: reduce injected context payload — concise alias contracts, deduped rules, lazy CODEBASE (#3174)
- **notifications**: dedup adopted occurrences by identity, not prose (#2935) (#3170)
- **subagent**: apply readable measure to authored background reports (#2931)
- **tui**: add opt-in readable measure for authored prose (#2931)
- **cmux-cua**: source-only registry extractor and reproduction note (#3019) (#3164)
- **maintenance**: attended same-machine recovery for expired coordination leases (#3160)
- **exec**: show producer activity facets in the footer (#2936) (#3146)
- **exec**: producer activity snapshots and native read path (#2936) (#3144)
- **cmux**: offline session revocation and quiescence model (#3115 phase 2)
- **cmux**: offline pre-init peer binding and hard-kill contract (#3115 phase 1)
- **exec**: read-only native activity facets (#2936, native-first) (#3138)
- **cmux**: add fail-closed Computer Use adapter (#3115)
- **rpc**: add owner-generation binding snapshots (#3128)
- **cmux**: restore exact GSD conversations through cmux (#3093)
- **tui**: show compact previews for successful reads (#3091) (#3092)
- **rpc**: expose owner-bound binding snapshots (#3088)
- **cmux**: add optional GSD Vault lifecycle bridge (#3072)

### Fixed
- **ci**: restore native builds and check all five files before approval (#3439)
- restore extension routing hooks and shut down on lost terminal output (#3437)
- keep saved sign-ins and keys working after an upgrade (#3435)
- restore browser sign-in in the terminal and web setup (#3433)
- **gsd**: distinguish missing verification runs from failed checks (#3430)
- **gsd**: rename old plan folders after backup to speed up startup (#3425)
- **cli**: state the real session timeouts in headless help (#3429)
- **gsd**: keep hook retries from removing the wrong file (#3423)
- **worktrees**: keep conflicted worktrees and protect staged changes on main (#3421)
- **gsd**: make milestone stash commands portable (#3419)
- **headless**: wait for startup to finish moving the plan files (#3415)
- **cli**: load the built modules for worktree commands (#3417)
- **gsd**: preserve staged versions across milestone merges (#3413)
- **gsd**: finish a stopped move of the plan files or say why it did not (#3411)
- **worktrees**: keep local files when Git cannot confirm a milestone checkout (#3407)
- **gsd**: resolve pi-ai subpaths in checkout worktree merges (#3409)
- **headless**: finish local commands and report database refusals (#3405)
- **gsd**: keep a milestone open while its branch has unmerged work (#3403)
- **gsd**: keep a slice checkout whose Git record cannot be read (#3401)
- **gsd**: keep both plan folders when a stopped move to the new layout is resumed (#3399)
- **gsd**: keep worktree checks consistent when storage is unavailable (#3396)
- **scripts**: inspect GSD projection writes on Windows (#3394)
- **gsd**: keep local files out of unguarded milestone merges (#3392)
- **models**: keep the selected Bedrock model when only profile IDs remain (#3390)
- **gsd**: restore local files after a guarded milestone merge (#3388)
- **release**: show breaking changes first and support a one-run production version (#3385)
- **pi-ai**: estimate Kimi Coding K3.2 Flash usage at public API rates (#3383)
- **gsd**: let a later advisory verdict continue a blocking plan retry (#3381)
- **cli**: replace the broken model list download with a clear notice (#3355)
- **gsd**: keep unsaved work when leftover worktrees are cleaned up (#3372)
- **scripts**: read each secret scan exception as one rule (#3376)
- **gsd**: allow verdict saves after a successful same-model retry (#3378)
- **gsd**: stop naming an unchecked cause for repeated units (#3368)
- **gsd**: keep parallel worker status inside the project folder (#3367)
- **gsd**: limit hook result removal to the unit’s milestone folder (#3366)
- **gsd**: keep milestone cleanup focused on the selected files (#3363)
- **gsd**: pause for a person when milestone validation needs attention (#3359)
- **gsd**: pause auto mode when a blocking review refuses a plan (#3358)
- **gsd**: let a fallback model save its verdict after a rate limit (#3354)
- **ci**: fail package tests that end early or lose their summary (#3353)
- **gsd**: resume interrupted projection moves and copies, also on Windows (#3342)
- **gsd**: keep a copy of an edited summary when its unit is reopened (#3351)
- **gsd**: keep the interactive closeout out of a pending milestone completion (#3349)
- **ci**: keep weekly model catalogs in sync and require human review (#3347)
- **pi-ai**: correct Copilot GPT-6.1 Terra limits and routing (#3207)
- **gsd**: await provider registration in headless RPC workers before the first prompt (#3101)
- **ollama**: report real cost for cloud-routed models (#3105)
- **gsd**: reset timeout recovery state for each Task Attempt (#3155)
- **gsd**: complete a milestone whose branch was merged outside GSD (#3339)
- **ci**: classify both paths of a rename (#3338)
- **quick**: retry an interrupted headless task by number (#3337)
- **native**: exchange directories on Windows (#3334)
- **ci**: build the packages the native attended fixtures load (#3335)
- **gsd**: store slice artifacts under the slice's own name (#3325)
- **auto**: use the stored task recovery route instead of requesting it again (#3332)
- **gsd**: validate task Verify commands before saving plans (#3330)
- **gsd**: tie verification retry state to the Verify contract (#3183)
- **gsd**: only the owner session closes out a quick task (#3329)
- **auto**: count completed tool calls as idle progress (#3331)
- **gsd**: save post-unit hook activity logs (#3328)
- **auto**: replan a plain task blocker once before stopping (#3326)
- **claude-code**: support Claude Opus and Sonnet 5.6 (#3327)
- **gsd**: classify execute-task complexity from the saved task (#3311)
- **cli**: keep startup model and thinking overrides session-only (#3324)
- **gsd**: persist a version-stable Homebrew node path for the workflow MCP server (#3233)
- **deps**: update ws in the Pi install lock (#3323)
- **mcp-server**: accept targetRepositories on MCP planning tools (#3291)
- **rtk**: replace extract-zip with system tar for RTK installs (#3322)
- **gsd**: stop the whole process tree when ending agent processes on Windows (#3156)
- **pi-ai**: bound stalled Google Interactions and Pi Messages reads (#3278)
- **gsd**: explain Markdown plugins in explicit workflow runs (#3272)
- **gsd**: skip empty plan warnings for unplanned slices (#3271)
- **tui**: reserve space for AUTO progress before truncating the phase (#3270)
- **pi-ai**: bound stalled OpenAI and Azure Responses streams (#3269)
- **pi-ai**: time out stalled Anthropic SSE body reads (#3268)
- **pi-ai**: time out stalled Codex SSE body reads (#3264)
- **doctor**: capture each closed milestone root once per scan (#3263)
- **gsd**: count successful memory captures as loop guard progress (#3262)
- **pi-ai**: restore idle timeouts for stalled OpenAI-compatible streams (#3261)
- **headless**: allow the committed quick task’s own untracked summary (#3260)
- **headless**: distinguish post-activity errors from timeouts (#3259)
- **gsd**: warn when the integration branch cannot push after closeout (#3258)
- **git**: preserve published snapshots across remotes (#3257)
- **headless**: require explicit model activation before dispatch (#3256)
- **issue**: [Bug]: headless `next` and `quick` end a running unit after 15 seconds without events; `next` reports success (#3255)
- **issue**: [Bug]: RPC child crashes with write ENOBUFS on long replies (stdout has no backpressure) (#3254)
- **native**: delete Windows projection nodes with POSIX semantics (#3287)
- **issue**: [Bug]: Contributor guide forces an upstream base that direct clones lack (#3253)
- **gsd-agent-core**: activate tools registered after session start (#3288)
- **claude-code**: concurrency warning settles before naming an exiting CLI (#3133)
- **claude-code**: parallel tool_use starting after the first result is no longer dropped (#3063)
- **web**: run source-dev next dev with --webpack (#3294)
- **gsd**: allow milestone closeout when slices are skipped (#3293)
- **gsd**: use a served model for Anthropic key tests (#3248)
- **pi**: restore settings and TUI methods interactive startup calls (#3222)
- **pi**: restore v1.6.1 host-compat so extensions typecheck (#3211)
- **projection**: extend Windows exhaustion degradation to managed projection-history paths (#3193)
- **cmux**: publish approvable resume commands with conditional updates (#3152)
- **subagent**: bound long cmux task startup with a private script
- **universal-config**: omit MCP endpoint details from discovery output (#3191)
- **interactive**: expose thinking slash command in autocomplete (#3189)
- **cmux-cua**: treat inventory counts as source diagnostics (#3185)
- **projection**: degrade exhausted Windows projection sharing violations to plain-fs writes (#3176)
- **exec**: type row callbacks for strict typecheck
- **exec**: cap structured failure previews per block by visual rows
- **exec**: keep the cause at the end of a long structured stderr line
- **exec**: keep the failure cause visible in long error previews
- **exec**: address Copilot review on #3159
- **exec**: preserve call arguments and failure status (#2916)
- **cmux**: keep the exact-resume binding on shutdown (#3014)
- **extensions**: fail closed on duplicate runtime read names (#2936) (#3143)
- **gsd-agent-modes**: one compaction draws one summary card (#3126)
- **tui**: close exec purpose and warning rendering gaps (#3097)
- **gsd-agent-modes**: rebuilt chat turn keeps rows added while it streamed (#3119)
- **tools**: bash timeout is unambiguously milliseconds (timeout_ms) (#3120)
- **gsd**: parked milestones no longer surface artifact/DB drift as step-mode blockers (#3118)
- tighten execute-task prompts and stabilize workflow/cmux paths (#3102)
- **gsd**: resuming paused auto-mode now re-activates the shared phase state (#3085)
- **doctor**: release orphaned db-lock holders without a live workers row (#3053)
- **gsd**: handle valid Verify command forms (#3081)
- **tui**: preserve historical exec warning on errors (#3073)
- **gsd**: validate Verify paths before execution (#3071)
- **compaction**: cut before a tool-heavy turn when no cut point follows the budget (#3065)
- **gsd**: data-artifact snapshot compounds no longer demand browser evidence (#3056)
- **pi-tui**: overlap-frame changes no longer re-print scrollback rows (#3067)
- **graphify**: defer native writes and capture command scope (#3069)
- **gsd**: dock the ask_user_questions interview at full terminal width (#3042) (#3043)
- **graphify**: avoid directory writes for native read actions
- **gsd**: safely maintain expired coordination leases (W067) (#3046)
- **subagent**: running single-child invocations render as in progress, not failed (#3048)
- **gsd**: first-backfill legacy completion under a legacy-completed parent no longer reopens shipped work (#3050)
- **tui**: docked-overlay differential shrinks no longer leave the flushed mark below the screen top (#3051)
- **github-sync**: bootstrap resolves gh milestones by name and stops poisoning the mapping on failures (#3049)

### Changed
- **deps**: update alerted dependencies within current majors (#3374)
- **models**: refresh generated model catalog (#3312)
- pin gsd-browser 0.2.4 for checked downloads (#3357)
- **deps**: migrate daemon and web to Zod 4 (#3321)
- **deps**: update workspace dependencies (#3319)
- **models**: refresh generated model catalog (#3151)
- **models**: refresh generated model catalog (#3094)

## [1.23.0] - 2026-10-29

### Added
- **auto**: add native-approved bounded mechanical recovery (#2920)
- **gsd**: opt-in reuse of the executor's gsd_exec run in host verification (#2984)
- **gsd**: discussion.question_mode preference for plain-chat interviews (#2979) (#2980)
- **pi-tui**: opt-in fullscreen (alternate-screen) mode with pinned editor (#2952)
- **gsd**: surface bounded stderr diagnostics in failed exec previews (#2927) (#2943)
- **gsd**: keyboard-reachable complete-path copy actions for exec output logs (#2934) (#2939)
- **gsd**: surface exec purpose and output logs in tool rendering (#2914) (#2922)
- **subagent**: surface provider-reported child model (#2859)
- **gsd**: read-only /gsd prefs inspect with per-key provenance (#2397)
- **search**: add Firecrawl as a web search provider (#2789)

### Fixed
- **ci**: stabilize workflow performance baseline gate (#3037)
- **gsd**: retain safe DB-open classification in shadow loss accounting (#3010)
- **gsd**: show adoption preview identities and initial authority effects (#3013)
- **gsd**: show persisted reason and requested action in blocker inspect (#2948)
- **tui**: integrate native exec purpose and evidence warnings (#2917)
- **gsd**: retain worker identity through stop cleanup
- **auto**: add terminal stopped retirement for coordination workers (#3035)
- **gsd-agent-modes**: wire user keybindings.json into the pi-tui editor (#3032)
- **claude-code-cli**: anthropic image tool results no longer stored as text and re-sent every turn (#3031)
- **claude-code-cli**: unhandled stream block types no longer crash the turn (#3030)
- **gsd**: add terminal worker stop transition (#3029)
- **gsd**: untracked nested repos are external references, not snapshot failures (#3025)
- **tui**: mistyped slash commands stay correctable instead of vanishing (#3023)
- **tui**: rows deleted above the screen top no longer erase the screen-top row (#3021)
- **safety**: evidence cross-ref matches labeled gsd_exec runs exactly (#3016)
- **gsd**: explain epoch-zero blocker resolution prerequisite
- **auto**: harness aborts no longer re-arm the idle watchdog clock (#3007)
- **auto**: parked milestones no longer block the orphan-branch audit (#3003)
- **tui**: stop the unforced tall→tall shrink from re-emitting scrollback (#3002)
- **gsd**: distinguish terminal Task recovery from projection repair (#2978)
- **gsd**: refuse milestone validation when the isolated worktree is absent (#2999)
- **gsd**: state the enforced source revision in the validate-milestone prompt (#2998)
- **gsd**: reject SUMMARY saves on non-terminal slices and make the wedge clearable (#2995)
- **auto**: parked milestones clear their liveness wedges instead of blocking auto (#2993)
- **gsd**: advertise debug session log only when the companion log exists (#2992)
- **gsd**: bootstrapped PREFERENCES.md no longer fails skill_discovery validation (#2988)
- **gsd**: honest headless completion when a run parks on a discussion gate (#2987) (#2990)
- **gsd**: map legacy milestone status planning to in_progress (#2985) (#2989)
- **gsd**: allow one-hour gsd_exec verification timeouts on both routes (#2983)
- **gsd**: treat ff-merged milestone branches as contained when proving implementation evidence (#2976) (#2977)
- **gsd**: preserve Graphify caller scope and bounded source evidence (#2858)
- **gsd**: stop /gsd do re-dispatch from looping on unknown commands (#2785)
- **pi-ai**: route Copilot Responses-only models through supported endpoints (#2735)
- **copilot**: align reasoning capabilities and selectable effort (#2684)
- **gsd**: distinct resume diagnostics for sessionless subagent runs (#2973) (#2975)
- **pi-ai**: route Copilot GPT-6 through Responses and preserve provider errors (#2971)
- **mcp**: deliver oversized single-line MCP responses as labeled partial prefixes (#2967) (#2970)
- **gsd**: surface and reconcile failed GitHub sub-issue links (#2961) (#2965)
- **gsd**: show persisted blocker reason and requested action in inspect (#2962)
- **gsd**: serialize snapshot current/capturedAt first so the display head carries the decision tail (#2945)
- **gsd**: count active tool invocations separately from retained transcript cards (#2937)
- **gsd**: isolate cmux sidebar status ownership and coordinate shared progress (#2926) (#2942)
- **vscode**: resolve sidebar webview color roles through semantic theme tokens (#2941)
- **subagent**: render authored background reports as markdown (#2938)
- **vscode**: settle activity feed presentation honestly across run lifecycle (#2940)
- **gsd**: drop duplicate isAutoActive import in commands-debug (#2912)
- **legacy-import**: recover sync vision (#2792)
- **debug**: block auto-mode-active dispatch of /gsd debug investigations (#2813)
- **gsd**: resolve exact auto-pause blockers safely (#2865)
- **gsd**: guard BROWSER_REQUIREMENT_RE against desktop screenshot/snapshot compounds (#2909) (#2910)
- **pi-ai**: make MiniMax M3.1-Flash the direct default and pin its request contract (#2906)
- **gsd**: bound the claude-code background-task wait after a deferred result (#2904) (#2905)
- **gsd**: hold the claude-code SDK prompt open past the first result (#2902) (#2903)
- **subagent**: forward headless child ask_user_questions to the interactive parent (#2713)
- **gsd**: imported-complete milestones stop failing doctor on a missing SUMMARY (#2897)
- **gsd**: normalize delimiter characters in plan_milestone titles (#2588)
- **gsd**: don't quarantine a derived projection that matches its DB render (#2895)
- **pi-ai**: convert a stalled stream body into a classified retryable provider error (#2644)
- **gsd**: show per-child live cost in the collapsed parallel batch overview (#2822)
- **gsd**: settle doctor-detected orphaned running Attempts under --fix (#2889) (#2891)
- **gsd**: add git.preserve_worktree_on_stop to keep milestone worktree on stop (#2888) (#2890)
- **gsd**: route interview dialog page scrolling through KeybindingsManager (#2885) (#2886)
- **gsd**: doctor evidence assessment survives pending-mutation publication failure (#2883) (#2884)
- **gsd**: canonical evidence preserve retains a copy instead of moving the projection (#2881) (#2882)
- **gsd**: converge retired journal entries within one recovery pass (#2879) (#2880)
- **gsd**: escalate repeated loop-guard blocks to a sanctioned auto pause (#2877) (#2878)
- **gsd**: honor git.auto_push at solo-mode milestone closeout (#2874)
- **gsd**: expose verification_source_exclude_paths preference for source-revision snapshots (#2873) (#2875)
- **gsd**: pre-merge check auto-detect uses the project's package manager (#2870) (#2872)
- **gsd**: multi-sentence prose Verify blobs embedding commands are prose, not one runnable command (#2868) (#2871)
- **gsd**: drift repair consumes the receipt-gated verification-pause state; blocker names the settle exit (#2864) (#2867)
- **gsd**: dock the ask_user_questions interview below the transcript (#2634) (#2866)
- **gsd**: name the /gsd auto exit for a terminal replan Recovery Action (#2793)
- **gsd**: graphify freshness covers working-tree state; make edge semantics explicit (#2857)
- **gsd**: return identity-drifted recovery evidence to review instead of wedging the projection root (#2861)
- **gsd**: read staged-SUMMARY classification through orphaned running attempts (#2855) (#2860)
- **gsd**: reclaim milestone leases from dead holders at every claim site (#2851) (#2854)
- **gsd**: judge capitalized prose before the flag heuristic in isLikelyCommand (#2849) (#2853)
- **gsd**: tolerate identity-matched terminal dispatch on failed attempt settlement (#2850)
- **gsd**: expose full subagent tasks and live detail on expand (#2848)
- **gsd**: doctor's resolve-evidence discard discloses the canonical projection deletion (#2847)
- **gsd**: persist external usage so resumed sessions restore subagent cost (#2845)
- **gsd**: stream cmux subagent activity and usage live via stdout tail (#2844)
- **gsd**: derive the workflow database location's projectRoot from the path contract (#2843)
- **claude-code**: compose catalog thinking metadata into curated model entries (#2830) (#2842)
- **gsd**: surface a plan-milestone verify-fail instead of wedging on a missing projection (#2827) (#2840)
- **gsd**: keep auto-mode model/thinking restores out of the stored defaults (#2828) (#2838)
- **gsd**: ignore all runtime-written .gsd/ paths in tracked-.gsd repos (#2839)
- **gsd**: resolve host verification preferences from the session basePath (#2833)
- **gsd**: stop writing unknown preference defaults and preserve PREFERENCES.md comments (#2832)
- **subagent**: support background parallel and chain batches (#2820) (#2825)
- **gsd**: include live subagent usage in the session cost footer and parallel subtotal (#2821)
- **gsd**: finish abandoned in-flight evidence resolutions in degraded mode (#2819) (#2823)
- **gsd**: resolve recovery evidence without the native projection lock (#2815) (#2816)
- **pi**: decouple bundled doc paths from PI_PACKAGE_DIR branding shim (#2809) (#2812)
- **gsd**: pause auto before /gsd debug dispatch (#2810) (#2811)
- **gsd**: release stale durable commit-repair retry on failed dispatch (#2806) (#2808)
- **pi-tui**: compound-shrink deletion-aligned keep-top for end-of-turn forced repaints (#2804)
- **gsd**: stop PROJECT save from clobbering milestone titles, phase dirs and done history (#2801)
- **gsd**: close out quick-task branch on agent_end instead of first turn_end (#2791) (#2799)
- **gsd**: repair placeholder session model after session_start provider registration (#2782) (#2797)
- **gsd**: direction-aware lifecycle_shadow_mismatch doctor severity (#2778)
- **gsd**: settle user-paused Task Attempts as user-pause, not stale-worker (#2787)
- **gsd**: stop the doctor snapshot gate reporting whitespace as conflict markers (#2786)
- **gsd**: keep in-use worktrees out of worktree clean and report partial removals (#2788)

### Changed
- **models**: refresh generated model catalog (#3034)
- **deps**: bump @modelcontextprotocol/sdk from 1.29.0 to 1.32.0 (#2949)
- **models**: refresh generated model catalog (#2924)
- **gsd**: replace CommonJS require with ESM import in worktree-integrity test (#2921)
- **models**: refresh generated model catalog (#2794)

## [1.22.0] - 2026-10-12

### Added
- **gsd**: make Claude Haiku 5.5 the default light-tier model (#2702)
- **pi-ai**: add Claude Haiku 5.5 to the model catalog with adaptive-only and temperature guards (#2701)

### Fixed
- **vscode**: guard canonical native Copilot project-context reads (#2699)
- **mcp-server**: bound Windows process queries and prepare complete SDK graph for Windows MCP tests (#2718)
- **native**: correct macOS descendant PID count handling (#2736)
- **gsd**: make complete-milestone prompt receipt-aware like the closeout guards (#2772) (#2773)
- **gsd**: let accepted milestone validation cover historical UAT failures at closure (#2770) (#2771)
- **gsd**: allow uat dispatch while milestone validation is blocked (#2769)
- **gsd**: batch per-path synchronous git spawns on the /gsd auto path (#2767)
- **gsd**: make /gsd auto respond to Enter and Escape and keep the TUI live during verification (#2765)
- **providers**: stop CLI readiness probes from blocking the event loop (#2763) (#2764)
- **subagent**: disclose single-mode-only background execution in tool contract (#2761)
- **gsd**: drop superseded decision mirrors from active memory queries (#2756) (#2757)
- **gsd**: exempt read-only workflow queries from the per-tool loop cap (#2753) (#2754)
- **native**: name the target in projection root kind-mismatch rejections (#2752)
- **gsd**: name the node the projection root lock structurally rejects (#2751)
- **gsd**: re-arm the unit hard timeout when the recovery steer gets no answer (#2750)
- **gsd**: repair an abandoned staged task SUMMARY in the milestone worktree (#2749)
- **gsd**: name a working exit when gsd_task_complete finds no claimed Attempt (#2748)
- **mcp-server**: fail closed when a configured workflow bridge module fails to load (#2741) (#2747)
- **gsd**: merge caller-supplied hooks with the native PreToolUse guards (#2742) (#2745)
- **gsd**: import slice goal/demo/success_criteria from the slice PLAN during recover (#2740)
- **release**: authenticate published prerelease for continuation (#2690)
- **gsd**: verify every depth-verification gate answered in one ask_user_questions round (#2734)
- **vscode**: preserve stronger queued sidebar refresh intent and honest progress provenance (#2732)
- **mcp-server**: doctor-lite projection-gap findings name the re-render repair (#2651) (#2731)
- **gsd**: /gsd start and /gsd quick no longer crash outside a git repository (#2730)
- **gsd**: rename phase dir via bound checkout root and reconcile rows only when disk agrees (#2633) (#2727)
- **ollama**: mint unique tool-call ids per response to stop idempotency-key collisions (#2726)
- **safety**: judge compound closeout claims per part; one evidence row per gsd_exec (#2665) (#2724)
- **pi-tui**: never re-emit flushed scrollback when a line above the screen changes, and scroll the retired screen into scrollback
- **gsd**: backfill claude-code parallel tool_use args from the complete SDK message (#2585)
- **auto**: keep settled published tasks intact on post-closeout source drift (#2647) (#2723)
- **gsd**: report a live DB lock holder from /gsd status instead of a raw open error (#2720)
- **subagent**: detect a dead cmux wrapper instead of waiting out the 30-minute exit-file ceiling (#2721)
- **gsd**: treat repo-relative executables and env-prefixed commands as commands (#2664) (#2719)
- **gsd**: exempt blocker-accepted tasks' pending gates from closeout (#2687) (#2716)
- **pi-ai**: guard Claude 5.x strict request surface on Bedrock, relays, and Opus 5.5/Fable entries (#2645)
- **gsd**: no unknown-model routing warning when dynamic routing is off (#2703)
- **auto**: settle orphaned running Attempts in clearLock, not just clearStaleWorkerLock (#2441)
- **pi-coding-agent**: skip .d.ts declaration files in extension discovery (#2641)
- **gsd**: treat macOS 'write EIO' as recoverable pipe-closed (crash storm) (#2642)
- **async-jobs**: make await_job serve full output for truncated follow-ups (#2643)
- **gsd**: strip trailing punctuation from pasted /gsd recover ids (#2659)
- **gsd**: exempt reopened-slice orphaned SUMMARY artifact rows from drift (#2674)
- **cmux**: parse current CLI surface refs for subagent splits (#2695)
- **mcp-server**: atomically publish the PID registry (#2698)
- **gsd**: remove the stale SUMMARY when a task or slice is reopened (#2711)
- **gsd**: resume an execute-task after a user pause without /gsd recover (#2709)
- **gsd**: refuse units whose workflow tools cursor-agent cannot call (#2706)
- **build**: rebuild stale dist/resources in the dev CLI preflight (#2707)
- **gsd**: keep project root in the workspace folder outside git (#2708)
- **tui**: stop CR-only lines from hanging collapseCarriageReturnFrames

### Changed
- **models**: refresh generated model catalog (#2737)

## [1.21.1] - 2026-10-07

### Fixed
- **release**: wait for bounded npm registry propagation (#2688)
- **release**: verify npm artifact identity before accepting publication (#2686)

## [1.21.0] - 2026-10-07

### Added
- **gsd**: final removal gates, legacy counters, performance baseline and the truthful contract (#2681)
- **gsd**: run the Authority Epoch cutover on the first open by default (#2673)
- **gsd**: keep hook gate verdicts, closeout refusals and step retries in the database (#2662)
- **gsd**: add /gsd db prune-quarantine for preserved projection copies (#2663)
- **gsd**: require a source-commit receipt before a Task publishes or a Slice completes (#2660)
- **gsd**: store statement decision impacts and show the supersede in DECISIONS.md (#2657)
- **gsd**: finish the Lifecycle Kernel: interactive claims, remediation dispatch, typed outcome event, pause blocker rows (#2655)
- **gsd**: store an answered ask_user_questions round as Open Question, interaction and Answer rows (#2632)
- **gsd**: store escalation claims, replan triggers and remote question prompts as database rows (#2629)
- **gsd**: store work checkpoints and the discuss-to-auto handoff in the database (#2625)
- **gsd**: apply migrate only for an approved Preview hash and make recover and doctor DB-first (#2631)
- **gsd**: store routing history and decide auto run state from the database (#2627)
- **gsd**: store write-gate state as database rows shared by the host and the workflow MCP child (#2624)
- **gsd**: claim custom workflow steps as dispatch rows (#2623)
- **gsd**: apply a conflicting KNOWLEDGE.md row by explicit recover choice (#2622)
- **gsd**: store the PROJECT milestone sequence as rows and read reactive task IO from task rows (#2620)
- **gsd**: close out a waived milestone through the Closeout Plan and record the integration branch in a Domain Operation (#2621)
- **gsd**: store the auto-mode pause as a row and decide resume replay from the dispatch row (#2619)
- **gsd**: store the unverified-legacy evidence marker of an imported completion in the lifecycle backfill (#2612)
- **gsd**: store every verification retry, its count and the exhausted mark on the dispatch row (#2618)
- **gsd**: read budget spend and history from the database and add typed capture and steer commands (#2615)
- **gsd**: bind verification and UAT evidence to database rows and hold dependent slices for a UAT verdict (#2616)
- **gsd**: build the knowledge graph from the database and add typed milestone commands (#2614)
- **gsd**: fence legacy status changes and close unadopted-row writers after the Authority Epoch cutover (#2610)
- **gsd**: store custom workflow runs and step state in the database (#2609)
- **gsd**: judge verification and UAT evidence from host-recorded exec runs (#2605)
- **gsd**: read external surfaces from the database and add a typed RPC workflow command (#2606)
- **gsd**: store the planner retry after a failed pre-execution check on the dispatch row (#2603)
- **gsd**: store captures and backlog items in the database (#2601)
- **gsd**: close out a milestone through a Closeout Plan and Settlement Receipts (#2596)
- **gsd**: fence hierarchy rows without a lifecycle row after the Authority Epoch cutover (#2595)
- **gsd**: let gsd_decision_save supersede a decision and capture question rounds in the database (#2593)
- **gsd**: store the sidecar queue as rows linked to the dispatch row (#2592)
- **gsd**: add opt-in lifecycle backfill and authority cutover on database open (#2591)
- **gsd**: answer the read interface from canonical lifecycle rows after the Authority Epoch cutover (#2589)
- **gsd**: import KNOWLEDGE.md rows through the /gsd recover Import Preview (#2587)
- **gsd**: store zero-tool, tool-unavailable and pre-exec retry budgets on the dispatch row (#2583)
- **gsd**: read deep project setup stages from the database (#2573)
- **gsd**: store Task escalations as database Open Questions (#2563)
- **gsd**: add milestone hierarchy tools backed by Domain Operations (#2548)
- **gsd**: store steer overrides in the database and render OVERRIDES.md from it (#2555)
- **gsd**: adopt every unadopted lifecycle row with one lifecycle.backfill operation (#2550)
- **gsd**: deliver Projection Work per row with a renderer registry and truthful settlement (#2529)
- **gsd**: bind the project database to one checkout and block empty-database starts (#2528)
- **gsd**: persistent turn-state status indicator (#2374) (#2506)
- **subagent**: show requested model, thinking, and elapsed time for parallel workers (#2498)
- **gsd**: opt-in session-level idle watchdog for auto-mode (#2373) (#2493)
- **pi**: phase_change extension event (#1999) (#2483)
- **pi**: addTools/removeTools delta composition for adjust_tool_set (#1998) (#2480)
- **pi**: expose gsd dispatch context on before_agent_start (#1997) (#2479)
- **gsd**: show dynamic-routing tier in the live AUTO strip (#2395) (#2469)
- **mcp-server**: disclose the client-connection lifetime of gsd_execute sessions (#2467)
- **models**: add Claude Opus 5.5 and make it the default Anthropic model

### Fixed
- **gsd**: refresh the PROJECT Milestone Sequence rows inside the Import Application (#2661)
- **gsd**: make the write guard name the real owner on every managed projection (#2656)
- **gsd**: take prompt narrative and the milestone list from the database (#2630)
- **gsd**: refuse an empty database beside tracked root projections, add /gsd db start-empty and hold dispatch on pulled changes (#2626)
- **gsd**: route dispatch, queue and eligibility decisions through the lifecycle read interface (#2604)
- **gsd**: coordinate parallel workers through command_queue and keep the database as merge authority (#2617)
- **gsd**: claim project-level units under the active milestone and drop the workflow_prefs_captured key (#2613)
- **gsd**: keep a milestone branch when its recorded merge commit is dropped (#2611)
- **gsd**: read completion evidence from database rows, not projection files (#2608)
- **gsd**: keep the project database as the only authority across worktree merges (#2607)
- **gsd**: decide completion handoff, guided menus and discuss state from database rows (#2597)
- **gsd**: decide unit completion and dispatch from database rows (#2590)
- **gsd**: read unit runtime records, hook state and the run-uat counter from the database (#2586)
- **web**: read project picker progress from the database, not STATE.md (#2584)
- **gsd**: save gsd_summary_save and gsd_uat_result_save rows in one Domain Operation each (#2580)
- **gsd**: never fail a tool or block dispatch on a projection fault (#2578)
- **gsd**: add one lifecycle read interface and never count a discarded milestone as done (#2577)
- **gsd**: let Slice closeout accept completions adopted by import or lifecycle backfill (#2576)
- **gsd**: read project knowledge from the database and stop the startup KNOWLEDGE.md import (#2566)
- **gsd**: adopt the milestone lifecycle in the milestone.register operation (#2575)
- **gsd**: block agent writes to managed .gsd projections and name save tools (#2574)
- **gsd**: read milestone events and the discuss handoff from the database only (#2572)
- **gsd**: make recover import root registries and keep plain doctor read-only (#2570)
- **gsd**: give adopted cancellations a Waiver and stop refusing open work under a completed parent (#2571)
- **native**: repair replayable tree deletion for nested trees and on Windows (#2569)
- **gsd**: render every projection in the full rebuild from the database (#2568)
- **gsd**: render STATE.md after gsd_summary_save and /gsd queue reorder (#2567)
- **pi-tui**: keep retained screen top on small tall-frame shrinks (#2541)
- **gsd**: stop reading STATE.md as status authority when the database is open (#2562)
- **gsd**: keep claude-code final message in streamed block order (#2540) (#2564)
- **gsd**: mirror claude-code streamed blocks into the start partial (#2539) (#2561)
- **gsd**: read pause receipt, reopen reason and paused session from the DB (#2559)
- **gsd**: check the empty database and the checkout binding in the reopen seams (#2557)
- **mcp-server**: exclude outside-rootDir test files from build:test (#2556)
- **gsd**: fail closed in coordination writers and post-unit verification when no DB is open (#2553)
- **gsd**: make workflow_outbox an audit link by dropping its delivery columns (#2552)
- **gsd**: fit the plan-slice sync-dispatch guidance under the prompt size gate (#2533)
- **gsd**: keep host-task batch header honest after row expiry (#2533)
- **gsd**: show native Agent fan-out in the dashboard and require synchronous dispatch (#2533)
- **gsd**: make undo, recover and doctor DB-first and consented (#2549)
- **gsd**: run non-hierarchy workflow writes as Domain Operations with session revision fencing (#2547)
- **gsd**: remove implicit disk-to-DB writes from derive, dispatch, reconcile and handoff (#2546)
- **gsd**: keep the claude-code turn open while background tasks settle (#2534)
- **mcp-server**: declare settleDisposition on gsd_task_settle (#2536)
- **gsd**: shift claude-code streamed event indices past each sub-message's builder (#2538) (#2542)
- **gsd**: drift-check and render milestone artifact rows at their own paths (#2535)
- **gsd**: log instead of comment-only catch in stale-lease release (#2532)
- **gsd**: render STATE.md from one renderer after every mutation and in every rebuild (#2526)
- **gsd**: retire the session worker on loop exit and guard clearLock against live pids (#2532)
- **gsd**: treat non-array ask_user_questions questions as absent in gate hooks (#2530) (#2531)
- **gsd**: run park, unpark, discard, reorder and skip as Domain Operations (#2527)
- **gsd**: save decisions through a decision.save Domain Operation (#2525)
- **gsd**: fail closed when the workflow DB is unavailable (#2523)
- **gsd**: store KNOWLEDGE rules in the database and render KNOWLEDGE.md after every capture (#2524)
- **gsd**: make database open, recovery and restore fail closed and keep a copy (#2522)
- **gsd**: stop file state, web requests and cleanup from erasing database content (#2518)
- **gsd**: use one lifecycle status vocabulary and treat deferred slices as terminal (#2519)
- **tui**: bound interactive shutdown with a hard-exit watchdog (#2516)
- **gsd**: stop recording read-only gsd_exec_search as execution evidence (#2514)
- **gsd**: surface planning_blocked in doctor, stop false missing_roadmap for never-planned milestones (#2512)
- **gsd**: ignore workflow-MCP runtime settings file in baseline gitignore (#2509) (#2511)
- **release**: ignore workflow-MCP runtime file in acceptance-bed evidence capture (#2508)
- **gsd**: gate task publication on worktree integrity and surface audit observation loss (#2442) (#2507)
- **gsd**: refuse legacy completion projections for canonical non-terminal Tasks (#2348) (#2505)
- **pi-ai**: guard strict-param models (Sonnet 5.5) from rejected request params (#2504)
- **gsd**: copy opt-in worktree-files allowlist into new worktrees (#2386) (#2503)
- **gsd**: validation-source-drift recovery hint named an unparsable command (#2433) (#2434)
- **gsd**: restore missing canonical open-item lifecycle authority in shadow repair (#2313) (#2492)
- **auto**: watchdog pause orphaned in-flight unit attempts via premature lease release (#2429) (#2431)
- **subagent**: revalidate child liveness so a dead child cannot stall a run forever (#2364) (#2466)
- **gsd**: backlog commands silently deleted unparsed BACKLOG.md lines (#2446) (#2447)
- **gsd**: DECISIONS.md renderer corrupts rows on multi-line decision fields (#2422) (#2423)
- qualify task evidence from the final staged row (#2338) (#2400)
- **gsd**: grace the just-claimed resumed successor on its first reconcile pass (#2416) (#2486)
- **gsd**: stamped newline-less projections wedge reconciliation on phantom drift (#2427) (#2430)
- retry stale worktree removal on transient locks (#1987) (#2401)
- **test**: repair main CI regressions (uat-dispatch fixture hash, tiny-milestone e2e revision drift) (#2502)
- **gsd**: label skill-health report as availability, not usage (#2495) (#2499)
- **gsd**: classify finalize refusals as stop, not retry (#2046 minimal) (#2497)
- **gsd**: pin capability_routing default contract to router default (#2397 stage 1) (#2496)
- **gsd**: subjective UAT supersession by ID and actionable unsatisfied-criterion errors (#2341) (#2494)
- **cli**: sanitize nested-install env and verify installed version after upgrade (#2435) (#2491)
- **native**: latch unhealthy ProjectionRootIdentityLock, degrade to plain-fs fallbacks (#2355) (#2489)
- **gsd**: skip UAT re-dispatch predating accepted milestone validation (#2347) (#2488)
- **gsd**: converge lifecycle shadow drift at reopen and surface it in doctor (#2440) (#2487)
- **mcp-server**: read flat-phase roadmap layout correctly (#2424) (#2485)
- **gsd**: re-arm lease fencing across finalize retry (#2443) (#2484)
- **gsd**: supervised quarantine of stale control-publication intents (#2154) (#2482)
- **gsd**: mint task-cancellation waivers on replan and widen closeout readers (#2481)
- **gsd**: retire journaled exchange after repeated transient replay failures (#2108) (#2478)
- **gsd**: accept per-entry thinking on fallbacks[] entries (#1270) (#2477)
- **gsd**: render decision choice/rationale into model-visible content (#2476)
- **gsd**: frontmatter-aware, complexity-advisory subagent model guidance (#2475)
- **claude-code**: register catalog Claude models and make thinking checks additive (#2437) (#2474)
- **gsd**: notify on startup model fallback and survive torn models.json reads (#2077) (#2473)
- **gsd**: collect artifact rows in liveness target hash for artifact-only units (#2384) (#2472)
- **gsd**: receipt-gated verification-paused reconcile for stranded tasks (#2334) (#2471)
- **gsd**: reject non-sha256 testedSourceRevision at milestone validation persistence (#2450) (#2470)
- **gsd**: add /gsd wedge ack step-mode acknowledgment surface (#2159) (#2468)
- **mcp-server**: name the holder and remedy when the single-writer guard refuses to start (#2465)
- **subagent**: wake session when a detached dispatch completes (#2363) (#2464)
- **tui**: stop clean repaints erasing lines never flushed to scrollback (#2463)
- **pi-tui**: verify and expose modifyOtherKeys keyboard capability (#2372) (#2462)
- **tui**: cap expanded tool card output and collapse \r frames (#2461)
- **gsd**: make overlay fallback chord reachable on legacy terminals (#2371) (#2460)
- **gsd**: honor GSD_MILESTONE_LOCK in the welcome header (#2459)
- **gsd**: doctor stops prescribing unexecutable validate-milestone on closed milestones (#2439) (#2458)
- **gsd**: gate completed-milestone-reopened drift on a covering milestone.completed event (#2457)
- **gsd**: stop BROWSER_REQUIREMENT_RE flagging LLM snapshot compounds (#2436) (#2456)
- **gsd**: reject CJK prose punctuation in verify commands at plan time and gate (#2455)
- **pi-ai**: prefer live per-call context over cumulative claude-code usage (#2454)
- **pi-ai**: strip images from is_error tool_result and hoist to sibling content (#2453)
- **gsd**: record MCP workflow deadline timeouts as inconclusive, archive blocked evidence (#2452)
- **gsd**: auto-prepare workflow MCP across providers (#731)
- tolerate slow npm publish propagation
- **gsd**: publish stranded durable task successes and detect the wedge (#2417)
- **subagent**: name exit status, model, and stop reason when no valid final response (#2412)
- **auto**: fold slice-level RESEARCH progress into parallel-research liveness snapshot (#2411)
- **gsd**: Windows verify-gate and stale worktree removal fixes (#1987, #2087, #2338, #2399) (#2410)
- **pi-coding-agent**: unwrap leaked parameter-wrapper strings in edit tool aliases
- **pi-coding-agent**: recover edit tool calls that misname the edits field
- **gsd**: recover from a stale milestone lease in the orchestrator dispatch claim path
- use current cmux pane surface commands
- capture Claude Code UI context before each agent turn
- name missing slices in the browser evidence gate error
- **model-router**: correct gpt-5.6-luna/terra capability-tier misclassification
- **gsd**: rewrite-docs Context Mode guidance names only contracted tools
- **gsd**: budgeted credential-cooldown retries no longer trip the liveness backstop

### Changed
- **gsd**: delete the unadopted branches, /gsd verdict and the legacy completion paths (#2677)
- **gsd**: the generic status writer refuses rows without a lifecycle row (#2676)
- **gsd**: route the question, blocker and readiness reads through the lifecycle read interface (#2654)
- **gsd**: route the last decision sites through the lifecycle read interface (#2650)
- **gsd**: route closeout, planning and recovery decision sites through the lifecycle read interface (#2628)
- **gsd**: delete the unreachable pre-execution findings session path (#2594)
- **gsd**: run the unit phase directly instead of through a one-node scheduler graph (#2581)
- **gsd**: write every baselined projection file through one write rule (#2579)
- **gsd**: delete dead legacy dispatch, command-queue and DB writers (#2521)
- **models**: refresh generated model catalog (#2336)
- optimize refreshToolRegistry with deterministic cache and active-tool guard

## [1.20.1] - 2026-09-18

### Fixed

- **gsd**: reclaim milestone leases held by verifiably-dead local workers
- **gsd**: journal and surface discarded scheduled wakeups on non-completed units
- **claude-code**: shield gsd-core-owned skills from the interactive Skill surface
- **gsd**: warn when gsd_plan_slice persists zero non-skipped tasks
- **mcp-server**: resolve milestone projections on flat-phase-layout projects
- **claude-code**: disallow Claude Code's native task tools under gsd-pi
- **gsd**: uat_result_save rejects a PASS check citing failed uat_exec evidence
- **pi-tui**: bound clean repaints to the viewport so flushed scrollback is never re-committed
- **gsd**: write-gate fail-open warning states the intentional contract
- **gsd**: reassess-roadmap completions advance the liveness wedge and stop the reassess loop
- **gsd**: tell the pre-exec repair loop why a Verify command reads as prose
- **gsd**: gate-evaluate units fail loudly and dispatch synchronously
- **gsd**: render the ask-user interview as an overlay and pin status-widget height
- **gsd**: silently skip skipped slices in the PLAN checkbox projection
- **gsd**: prefs wizard omits uat model phase and drops thinking on re-select
- **gsd**: worktree orphan reconcile fails loudly and stops auto-mode resume (#2322)
- **gsd**: compound gsd_exec evidence mismatches state execution provenance (#2327)
- **wave8**: import deriveSliceScope for local auto-prompts use
- **wave8**: import deriveSliceScope and use SliceRow goal for scope
- **init**: defer parse-cache registration and extract uat-types leaf module
- **types**: guard defaultResolutionPaths in evidence resolution validation
- **gates**: restore adopted-milestone gate closure guard and prove closeout writes
- **stabilization**: wave 8 decisions register enforcement at plan time (#2248)
- **stabilization**: wave 7 Windows evidence exchange and pi-agent test harness (#2178, #2140)
- **stabilization**: wave 6 stale wedge GC for interrupted closeouts (#2159)
- **stabilization**: wave 5 closeout refusal and startup resilience (#2033, #2077, #2294)
- **stabilization**: wave 4 platform, provider, and test hygiene (#2086, #2139, #2250, #2114)
- **stabilization**: wave 3 verification and pre-exec (#2290, #2259, #1994, #2248)
- **stabilization**: wave 2 closeout and lifecycle authority (#2239, #2267, #2313, #2126)
- **stabilization**: Wave 1 auto-mode wedge recovery (#2314, #2310, #2309) (#2316)
- **stabilization**: wave 1 auto-mode wedge recovery (#2314, #2310, #2309)
- **gsd**: clamp passing class verdict under non-succeeded milestone validation

### Changed

- **gsd**: rebuild markdown skips projections whose write is already applied

## [1.20.0] - 2026-09-12

### Added

- **hermes**: notify on a stalled running session (#2210)
- **gsd**: preserve effective model and routing provenance on assistant messages (#2285)
- **gsd**: show current dispatched model in the AUTO status strip (#2262)

### Fixed

- **gsd**: scope external skill activation reads
- **gsd**: embed effective config in /gsd settings prompt (#2303)
- **gsd**: tolerate "Provider error:" prefix on status-only 400 (wedge W-a8123253)
- **gsd**: classify status-only '400 Bad Request' as transient network error
- **gsd**: omit legacy verdict override from adopted milestone blockers
- **hermes**: mark MCP sidecar GSD_MCP_CLIENT_MANAGED to survive executor spawn
- **gsd**: render the subjective UAT answer binding in the prepare tool text (#2298)
- **hermes**: capture the delivery target per run so async notifications arrive (#2293)
- **gsd**: quoted shell arguments no longer feed the verify prose heuristic (#2292)
- **gsd**: stop launch cleanup from deleting user-owned skill directories (#2289)
- **github-sync**: honor git.merge_strategy when merging slice PRs (#2280)
- **gsd**: stop emitting trailing whitespace in summary frontmatter (#2254)
- **gsd**: pause recovery-exhausted validate-milestone instead of clobbering VALIDATION.md (#2252)
- **gsd**: surface quarantined bytes in self-heal message
- **gsd**: surface unresolved recover diagnoses with file/line
- **gsd**: surface foreign-key violations in recover errors
- **gsd**: explain missing-PLAN lifecycle recover failures
- **gsd**: add consistent baseline formatting for legacy-import errors
- **mcp**: verify DB values against mismatched projections
- **tui**: stop pinned zone mirroring text still visible in the transcript
- **gsd**: add blocker-accepted closeout disposition with no-rerun replan (#2284)
- **gsd**: converge journaled exchange replay before replaying identities (#2283)
- **gsd**: surface the recovery action id on blocker receipts (#2271)
- **gsd**: parse flags out of the /gsd park milestone id (#2270)
- **gsd**: surface park DB-sync failures and make failed parks retryable (#2269)
- **mcp**: match smoke counts to producer contract
- **mcp**: tighten smoke probe payload validation
- **mcp**: validate canonical read evidence in host smoke probe
- **gsd**: make plan-slice re-dispatch idempotent over existing pending rows (#2266)
- preserve abort origins and record timeout dispatch failures (#2265)
- **gsd**: let milestone.validate persist non-pass verdicts (V49) (#2264)
- **gsd**: accept UAT in gsd_summary_save (#2263)
- **gsd**: actionable error when test resolver hits an unbuilt workspace dist (#2261)
- **gsd**: accept decorated and descriptive verdict strings at the gate (#2260)
- **gsd**: disable _desiredSegmentsCache to fix streaming regression

### Changed

- **deps**: bump sharp to 0.35.4 and vitest to 4.1.11
- **models**: reconcile model-router registry with the 2026-09 catalog refresh
- **models**: refresh generated model catalog
- **deps**: bump next from 16.2.11 to 16.3.3

## [1.19.0] - 2026-09-09

### Added

- **vscode**: add Copilot project read tools
- **gsd**: expose progress read metadata
- **mcp**: GSD-side smoke probe and per-host checklist for canonical read tools (#2174)
- **vscode**: show DB-authoritative project progress in sidebar (#2136) (#2143)
- **gsd**: add gsd_project_snapshot canonical DB read tool (#2170)

### Fixed

- **gsd**: stop husk-task gates from wedging milestone closeout
- **gsd**: rebuild markdown projections at the invocation root
- **gsd**: make the headless query preview non-mutating
- **gsd**: stop doubling the colon in provider-error pause messages (#2229)
- **gsd**: match persisted tool calls structurally, not by activity-file grep (#2226)
- **gsd**: classify the lease-fencing abort as structural so the loop stops retrying (#2225)
- **gsd**: ack the resume-wedge before the session switch so refusals render (#2224)
- **gsd**: preserve the planned task title on legacy completions (#2220)
- **gsd**: dismiss pending elicitation when a unit is abandoned (#2214)
- **gsd**: enforce the blocking-rework gate on canonical task completion
- **gsd**: honor passing task evidence over command-not-found verify pauses (#2211)
- **gsd**: judge evidence cross-ref claims by the newest matching run (#2206)
- **gsd**: exempt bounded execution tools from the 5-minute stall watchdog (#2204)
- **gsd**: stop the bash write-guard from blocking read-only state access (#2201)
- **gsd**: pause with the finalize cause instead of wedging on identical finalize retries (#2199)
- **gsd**: enforce blocking post-unit hooks in step mode and persist gate state (#2197)
- **gsd**: validate run-hook IDs by unit type (#2196)
- **gsd**: normalize Markdown-formatted versions in the version check (#2192)
- **gsd**: claim successor attempt after an authorized recovery resume (#2190)
- **mcp**: block GSD_WORKFLOW_BRIDGE_TEST_DISABLE from secure_env_collect
- **mcp**: address PR #2187 review findings
- **vscode**: address PR #2179 review findings
- **legacy-import**: handle same milestone IDs with different unique id
- **vscode**: harden Copilot project read tools
- **vscode**: constrain Copilot project reads
- **gsd**: add GPT-6 Astra Copilot support
- **gsd**: recover milestone completion status from summaries
- **gsd**: honor auto_push at closeout when git.isolation is none (#2156)
- **native**: allow deletion while the SQLite identity lock is held on Windows (#2183)
- **gsd**: detect same-version resource drift via live fingerprint (#2163)
- **gsd**: fix streaming render starvation and CTRL+O flash (#2124)
- **gsd**: prevent UAT schema errors from poisoning retries (#2017)
- **pi-agent-core**: preserve isError from resolved tool results (#2016)
- **legacy-import**: handle contradictory task field in summary guard (#2152)
- **gsd**: refuse no-create opens of a deleted DB path before any handle exists (#2181)
- **gsd**: register out-of-band CONTEXT.md as a DB artifact at handoff (#2169)
- **gsd**: pause with blocker escalation at the verify gate instead of wedging (#2168)
- **gsd**: stop infinite redispatch when a retry-bound unit's dispatch fails (#2167)
- **gsd**: pause with cause on schema-rejected completions in the durable path (#2166)
- **gsd**: route execute-task git-commit retries through verification-retry (#2164)
- **hermes**: link gsd-mcp-server and emit version bounds in generated config (#2151)
- **vscode**: preserve opened sidebar sections across webview refresh (#2155)
- **pi-agent-core**: continue and surface max_tokens truncation instead of ending silently (#2161)
- **gsd**: stop classifying database snapshot wording as browser-required (#2162)
- **scripts**: suggest a valid Codex review command in pr-risk-check (#2160)
- **gsd**: drop unfixable compat-marker keys instead of quarantining the marker (#2147)
- **gsd**: stop doctor env_git_remote false 'unreachable' on healthy repos (#2146)
- **gsd**: keep blank lines truly empty in pushIndented PLAN.md output (#2145)
- **gsd**: isolate project snapshot DB handle (#2172)
- **gsd**: close Codex review findings on gsd_project_snapshot (#2175)

### Changed

- **gsd**: delete dead planner-handoff module (#2149)

## [1.18.0] - 2026-09-04

### Added

- **gsd**: refresh models and pricing in session (#2095)

### Fixed

- **issue**: bug: finalize/retry lease race + gsd_task_recovery_resume missing 'remediate' handler strands completed tasks (#2113)
- **gsd**: make Copilot suggestions fail closed (#2093)
- **gsd**: preserve GitHub Copilot catalog unknowns (#2092)
- **gsd**: browser daemon warm-up burns its full timeout on an inherited stdio pipe (#2104)
- **auto**: register liveness identity on rejected unit-run claim (#2097) (#2098)
- **gsd**: route Copilot Kimi, Gemini 3.x, Grok 4.6, MAI Flash Picker, and GPT-5.4 Nano (#2133)
- **pi-ai**: round catalog costs before writing JSON snapshot (#2122)
- **ci**: exempt generated artifacts from require-tests gate (#2121)
- **bug-2**: Milestone completion repairs only one pending gate per retry batch-repaired all evidence-authorized pending gates before canonical milestone completion.
- **bug-1**: Gate save reports failure after a successful database commit separated committed gate writes from no-op or failed plan projection handling.
- **gsd**: make progress reads database-authoritative (#2105)
- restore native coverage and agent-core subpath resolution (#2109)
- **issue**: unmerged-milestone-guard ignores prefs.main_branch when milestone has no <MID>-META.json, falsely blocks /gsd auto against master
- **issue**: [Bug]: reassess-roadmap metadataCorrections.completedSlices adopts slice lifecycle but skips task lifecycles (#2083)
- **issue**: [Bug]: auto-mode setModel persist:false is ignored — every unit dispatch rewrites the global settings.json default model (#2079)
- **e2e**: invoke the bootstrap entry in the runtime-local container (#2084)
- **cli**: self-repairing bin bootstrap resolves @gsd/* without lifecycle scripts (#2080)
- **gsd**: sibling-corroborated adoption for bare legacy-complete shadow descendants (#2075)
- **gsd**: repair evidence-backed lifecycle shadows before validation (#2002)
- **issue**: [Bug]: Legacy completed slices can't be lifecycle-adopted — reopen guard dead-locks milestone closeout (#2070)
- **issue**: [Bug]: milestone status 'cancelled' wedges auto-mode — roadmap-missing detector↔repairer asymmetry (#1651 class) (#2064)

### Changed

- **models**: refresh generated model catalog (#2120)
- **gsd**: remove dead Copilot catalog classification (#2094)

## [1.16.2] - 2026-08-25

### Fixed

- **tui**: hide completed project sentinel
- **headless**: classify live workflow outcomes structurally
- **gsd**: recover failed UAT closeout
- **legacy-import**: take only the code span of a Verification bullet as the verify command (#1982)
- **auto**: abort the live host turn on permanent provider-error pause; completion gate names its recovery lever and admits blocker reports (#1977)
- **state-reconciliation**: stop mapping remediation slice ids onto other slices' plan files (#1976)
- **auto**: keep the verification auto-fix retry bound attempt-independent and pause loudly on durable abort (#1972)
- **legacy-import**: carry Verification/Inputs/Expected Output from a task's ### section into its import claim (#1970)
- **headless**: keep timeout status when SIGTERMed child exits cleanly (#1969)
- **auto**: pause canonical needs-attention validation for human review instead of retrying into a wedge (#1966)
- **legacy-import**: map every checkbox task line in a nested slice plan (#1964)
- **pre-exec**: auto-repair planning-artifact refs in task inputs/files; lead retry context with real findings (#1962)
- **issue**: [Bug]: auto-mode escape-path violation — resumed-once task-recovery abort re-settled with dead worker names an already-consumed recoveryActionId as its only exit; transient Codex usage_limit_reached escalated to terminal abort (1.16.1) (#1917)
- **dashboard**: reload milestone data when the DB project revision changes (#1958)
- **gsd**: void stale abort route on task reopen so recovery levers stay live (#1948) (#1957)
- **issue**: [Bug]: resume-consumed abort route stays terminal after its retry succeeds — staged completion never reaches host verification, dead already-resumed lever is the only exit (1.16.1) (#1946)
- **issue**: [Bug]: orchestrator orphaned-active-unit guard deadlocks settled attempts with a never-resumed abort — agent-tool-only exit is unreachable and even gsd_task_recovery_resume cannot clear the guard (1.16.1) (#1942)
- **remote-questions**: add GSD_DISABLE_REMOTE_QUESTIONS guard and isolate ask-user tests (#1954)
- **baseline**: make per-invariant timeout overridable via GSD_BASELINE_INVARIANT_TIMEOUT_MS (#1953)
- **issue**: Windows: verification gate mangles nested-quote verify commands (cmd /c without windowsVerbatimArguments) -> deterministic host/agent divergence -> unbreakable finalize-break wedge (#1940)
- **issue**: [Bug]: provider usage_limit_reached during execute-task closeout strands a running Attempt with a dead lease; no in-context recovery can complete or settle it (#1918)
- **issue**: Legacy import drops completion state: CLOSED milestones import as active, done tasks import as pending (preview knows 173/174 done) (#1914)
- **verification-gate**: parse <item> wrappers in task Verify and stop silent fallback to package.json (#1951)
- **issue**: [Bug]: validate-milestone recovery tells validator to write VALIDATION.md instead of calling gsd_validate_milestone (#1921)
- **auto**: verify reassess-roadmap against the milestone-scoped ROADMAP-ASSESSMENT.md (#1950)
- **dispatch-guard**: do not block dispatch on an earlier placeholder milestone with no slice rows (#1949)
- **issue**: Windows: verification gate scores a missing OS command (grep 'is not recognized') as a real failure, not command-not-found -> unbreakable auto-fix loop -> liveness wedge (#1945)
- **issue**: [Bug]: post-execution import check cannot resolve `.d.ts` targets — `resolveImportPath` omits the extension, blocking task completion on committed generated declaration files (1.16.1) (#1938)
- **issue**: [Bug]: checkTmuxKeyboardSetup emits false positive warning when tmux show times out or returns undefined
- **issue**: Bug: gsd_task_complete knownIssues validation rejects LLM {"item": "..."} wrapper — wedges task as orphaned-active-unit (1.16.x)
- **issue**: [Bug]: `gsd_plan_slice` fails rendering projections on Windows with persistent `os error 32` after restart
- **issue**: Add a bounded selective route to discard orphaned milestone reservations (headless + slash)
- **bug-2**: Quick tasks have no non-interactive entry point headless quick tasks now return structured lifecycle details and meaningful failure codes.
- **bug-1**: CLI silently ignores `quick` and its task arguments direct `gsd quick` invocations now dispatch through headless mode without losing task arguments.
- **issue**: gsd quick lacks the right-sizing flags gsd-core has (--research/--validate/--discuss/--full)
- **bug-2**: Default 30-second exec timeout kills valid verification builds verification and build workloads now inherit the configured verification timeout without changing unrelated exec defaults.
- **bug-1**: Windows cmd.exe cannot execute forward-slash package-manager path Windows verification now invokes relative package-manager paths using native backslashes and an explicit `.\` prefix.
- **issue**: Depth verification ignores answers[id].answers result shape
- **issue**: [Bug]: gsd_exec default timeout is 30s (sourced from exec_timeout_ms, not verification_timeout_ms) — silently kills legitimate verify/build chains and mislabels them as timeouts, driving re-dispatch loops
- **bug-2**: Paused auto results discard typed projection-lock failures paused results preserve typed projection-lock failures through liveness adjudication.
- **bug-1**: Initial projection bootstrap locks the worktree CWD on Windows bootstrap now identity-locks `.gsd` instead of the worktree CWD.
- **ci**: land production npm releases through RELEASE_PAT (#1904)

## [1.16.1] - 2026-08-21

### Fixed

- **issue**: fix(gsd): prevent slice plans from assigning phase-owned lifecycle mutations to execute-task (#1899)
- **issue**: Branch isolation makes recorded integration branch disappear in unborn repositories (#1900)
- restore broken star history chart (#1902)
- **issue**: Re-entrant session lock acquisition releases ownership and wedges auto-mode (#1901)
- **issue**: migration staging resolves to live repo .gsd (#1866) (#1879)
- **issue**: Post-unit gates audit stale HEAD and ignore evidence-backed GSD-only task verification (#1898)
- **issue**: no sanctioned task lifecycle reconcile after repair (#1749) (#1893)
- **issue**: phase-dir slug drift and lock rmSync no-op (#1526) (#1892)
- **issue**: post-unit gates audit stale HEAD (#1431) (#1891)
- **issue**: gsd_milestone_reopen has no partial mode (#1854) (#1890)
- **issue**: plan-slice assigns execute-task-illegal lifecycle tools (#1530) (#1889)
- **issue**: stopAuto silently quarantines dirty worktree (#1492) (#1887)
- **issue**: schema overload has no retry for rotating fields (#1715) (#1886)
- **issue**: complete-slice cannot settle Waiver rejections (#1796) (#1885)
- **issue**: ROADMAP render-import grows M### title prefix (#1592) (#1884)
- **issue**: verify:merge fails on a fresh checkout without native test addon (#1582) (#1883)
- **issue**: stale projection journal wedges ROADMAP repair without native lock (#1755) (#1881)
- **issue**: team-suffix milestone ids create divergent phase dirs (#1581) (#1880)
- **issue**: background Agent subagents killed 600s after turn (#1855) (#1878)
- **issue**: scanDbHierarchy counts skipped slices omitted from ROADMAP (#1860) (#1877)
- **issue**: mcp_call never sends request _meta (#1792) (#1876)
- **issue**: --no-auth LAN error documents env recipes (#1635) (#1875)
- **issue**: source hash includes receipts and untracked scratch (#1819) (#1874)
- **issue**: discoverCommands splits quoted multi-line verify commands (#1798) (#1873)
- **issue**: boot sweep deletes user-created extensions (#1853) (#1872)
- **issue**: ScheduleWakeup collides with Claude Code native tool (#1847) (#1871)
- **issue**: cursor-agent hardcoded model catalog is stale (#1869) (#1870)
- **issue**: Migration import deadlocks: transformer synthesizes dual task claims and no supported path records preview resolutions (#1868)
- **issue**: [Bug] research-slice dispatches subagent with agent: 'scout' — no such host-registered agent type (#1865)
- **issue**: [Bug]: auto-mode deadlock — dispatch-rule-stop fails closed on a superseded attempt's consumed abort while every sanctioned recovery lever is circularly blocked (#1863)
- **issue**: [Bug]: slice-prefixed task ids make parseProjectionPlan return zero tasks — startup auto-rebuild never converges (1.16.0) (#1862)
- **issue**: [Bug]: v1.16.0 TUI shows only "Working..." — PR #1736 removed `partial` from delta events but agent-loop.ts never implemented the promised local accumulator (#1858)
- **issue**: Windows: post-#1801 projection-lock transient still wedges auto-mode — 3-strike budget truncates backoff to ~3s; exhaustion recurrence trips ADR-047 wedge (#1856)
- **issue**: Post-unit hooks dispatch on verify-staged Tasks before publishVerifiedTaskExecution (Task is not complete loop) (#1851)
- **issue**: Auto-mode wedge: terminal task-recovery abort + stale attempt.route idempotency key triggers iteration-error on re-dispatch (v1.16.0) (#1845)
- **issue**: Bug: gsd_task_complete verificationEvidence validation fails when passed as JSON string (#1849)
- **issue**: Auto-mode wedge: terminal task-recovery abort + stale attempt.route idempotency key triggers iteration-error on re-dispatch (v1.16.0) (#1846)
- **issue**: Milestone merge wedge: pre-merge auto-commit changes the verification-source hash, then closeout gate requires it unchanged (closeout-consistency-blocked, unrecoverable by retry) (#1840)
- **issue**: Auto deadlock: orphaned running validate dispatch + flat-phase milestone ID mismatch blocks execute-task attempts (#1821)
- **issue**: Orphaned active unit starves the liveness backstop (zero-iteration idle sessions) and task recovery is session-locked (#1843)
- **issue**: [Bug] Browser evidence gate ignores persisted browser_batch navigate+assert evidence, downgrades pass→needs-attention (#1831)
- **issue**: recover: legacy-import artifactFor() doesn't recognize flat-phase layout, blocks all recovery for drifted projects (#1830)
- **issue**: execute-task staged SUMMARY is written only into the worktree's gitignored .gsd — unmerged teardown orphans the file into an artifact-db-status-divergence wedge (1.15.0) (#1842)
- **issue**: [Bug]: checkCloseoutConsistencyGate checks for pending gates before closing them — order-of-operations wedge blocks milestone closeout (#1839)
- **issue**: [Bug] Pre-exec failure-context is process-memory only — plan-slice finalize-retry re-wedges across pause/resume on 1.16.0 (#1844)
- **issue**: [Bug]: gsd auto livelocks on a terminal non-resumable task-recovery abort — re-dispatches a superseding attempt, wedges with orchestration-stale-active-unit, blocks gsd_task_recovery_resume (1.15.0) (#1841)
- **issue**: cursor-agent execute-task cannot call gsd_task_complete → missing-executor-result retry wedge; remote_questions null stub still fails validation (1.15.0) (#1838)
- **issue**: [Bug]: terminal execute-task recovery writes a canonical SUMMARY while the task remains pending (#1837)
- **issue**: [Bug]: Repository Discord invite is stale despite consistency test (#1834)
- **issue**: auto: orphaned gsd processes lock the workflow DB (SQLITE_BUSY) and /gsd doctor --fix reports Clean, never repairs — permanent wedge (1.16.0) (#1832)
- **issue**: [Bug]: cancelled attempt leaks staged task summary that renderer perpetually re-projects into an unrecoverable artifact-db-status-divergence wedge (1.15.0) (#1829)
- **issue**: Subagent / --mode json cannot start stdio MCP: in-memory trust + !hasUI throw; no headless path (#1822)
- **issue**: Bug: same-session interruptStaleAttempt guard (<=) orphans running Attempts on re-dispatch — blocks slice-complete and task-reopen permanently (1.15.0) (#1823)
- **issue**: Auto-mode: complete-slice tool error is finalized as "next" (no-artifact never converted to a retry → deterministic liveness wedge) (#1820)

## [1.16.0] - 2026-08-17

### Added

- **gsd**: verify-after-write receipts for save-tool units (#1802)
- **gsd**: settle orphaned task attempts and add gsd_task_settle operator tool (#1777)
- **gsd**: collapse auto-mode onto the unit_dispatches UnitRun (ADR-048)
- **pi-ai**: add MAI Code 1.1 Flash routing
- **models**: add Claude Opus 5 across catalogs and registries
- **gsd**: delete leftover filesystem-state read path

### Fixed

- **gsd**: Windows projection-lock resilience — backoff, EXDEV fallback, transient-aware liveness (#1801)
- **output**: normalize markdown table separator formatting to pass MD055/MD056 (#1610)
- **gsd**: optimize streaming render pipeline to reduce TUI CPU churn (#1686)
- **verification-gate**: detect package manager and use correct run command (#1706)
- **gsd**: apply canonical list predicates before SQL limit (#1732)
- **gsd**: align canonical read errors across native and MCP (#1734)
- **pi-ai**: decouple delta events from accumulated message to eliminate O(n²) payload overhead  (#1736)
- **issue**: Auto-mode wedge: task-recovery-* retry branch omits retryActiveUnit → pinned lastAdvanceKey → orchestration-stale-active-unit wedge (1.15.0) (#1770)
- **doctor**: task_file_not_in_plan fires on every sibling slice in flat-phase layouts (#1797)
- **gsd**: sweep orphaned dispatches and self-heal Q8 gate rows (#1799)
- **gsd**: align artifact/DB divergence on disk-vs-DB truth (#1800)
- **gsd**: quote-aware verify substitution and flag-tolerant prose (#1807)
- **gsd**: actionable verification verdicts and honest timeouts (#1808)
- **gsd**: prefer project venvs for Python verification (#1809)
- **gsd**: parse plan numbers from suffixed slice IDs (#1810)
- **gsd**: bridge cursor-agent lifecycle tools and persist stdio MCP trust (#1811)
- **gsd**: out-of-surface blocker, convergent schema retries, plan-task cap (#1812)
- **gsd**: settle migration before drift reconciliation (#1806)
- **hermes**: resolve session key live instead of at registration (#1813)
- **pi-ai**: cast Gemini tool-choice literals for string-enum assignability
- **pi-ai**: keep google-shared type-only on genai and run vitest in CI
- **gsd**: register gsd_task_settle in workflow contracts and update v47 test fixtures
- **gsd**: satisfy tsc on UnitRun iteration narrowing and null identities
- **gsd**: fail-closed auto-mode closeout for remaining field wedges (#1754, #1739, #1726)
- **gsd**: group MAI cost under Copilot section
- **gsd**: group MAI cost under Copilot
- **issue**: fix(auto): degraded dispatch-claim silently proceeds with null dispatchId, execute-task throws 'requires a positive coordination dispatch identity' and wedges
- **issue**: Orphaned Task Attempt from a killed auto-mode process can never be settled (milestone_leases keeps no history)
- **read**: add requirement class filtering
- **bug-1**: Blank rationale crashes runtime-error verification finalization runtime-error verification failures now persist a meaningful, nonblank rationale.
- **read**: isolate canonical reads from global db handle
- **model-router**: remove duplicate claude-sonnet-5 registry rows
- **model-router**: drop duplicate claude-sonnet-5 rows that break tsc
- **issue**: auto-mode wedge: stale active-unit marker after abnormal unit exit triggers orchestration-stale-active-unit
- **gsd**: classify Anthropic cache_control.ttl 400 as model-error
- **issue**: [Bug]: slow startup when cursor-agent executable is on path without subscription
- **gsd**: restore single claude-sonnet-5 entry in model-router tables
- **issue**: [Bug]: auto-mode wedges with orchestration-stale-active-unit after task-recovery deferral leaves the orchestrator active-unit claim dangling (1.15.0)
- **model-router**: restore claude-sonnet-5 registry rows dropped by a merge
- **gsd**: persist CONTEXT-DRAFT artifacts from structured question rounds
- **gsd**: stop live derive from treating markdown as state authority
- **model-router**: restore claude-sonnet-5 registry entries dropped in #1705 merge
- **issue**: [Bug]: Worktree-isolated plan-milestone deadlocks against its own milestone lease (reentrancy gates key on project_root_realpath, which diverges across worktrees)

### Changed

- **gsd**: remove unused MEDIUM files and package deps (#1760)
- **gsd**: drop unused root packaging hoists and @types/picomatch (#1767)
- **gsd**: un-export unused src CLI symbols after glance (#1768)
- **gsd**: delete unused studio Electron scaffold
- **gsd**: delete unused gsd barrels, safe-fs, and interrupted-work
- **gsd**: delete unused pi-ai shims and mcp-server readers barrel

### Changed

- **gsd**: collapse auto-mode onto a single UnitRun — the claimed/running `unit_dispatches` row (ADR-048). `advance()` returns `dispatchId`; `getStatus().activeUnit` reads the database; `settle(dispatchId, outcome)` is the closeout seam.

## [1.15.1] - 2026-08-14

### Fixed

- **gsd**: fail-closed auto-mode closeout so a unit run cannot silently re-enter the same skip (#1754, #1739, #1726)
- **gsd**: persist a terminal task-recovery abort and stop re-dispatching that execute-task until resume (#1754)
- **gsd**: settle the active unit when verified-task publication fails, and recapture the host-verification source after deferred execute-task commit/hooks (#1739)
- **gsd**: do not re-project a leaked SUMMARY for cancelled/interrupted task attempts (#1726)

## [1.15.0] - 2026-08-12

### Added

- **model-router**: add claude-sonnet-5 to model capability registries
- **tools**: add gsd_requirement_list/get and gsd_decision_list/get (#1608)
- **pi-ai**: add missing kimi-coding subscription models to catalog
- **pi-ai**: add Kimi Code (subscription) OAuth provider

### Fixed

- **mcp-server**: register canonical read tools in contract order
- **issue**: [Bug]: unable to build with pnpm
- **gsd**: remove duplicate sonnet-5 keys after main rebase
- **gsd**: dedupe sonnet-5 model-router keys
- **gsd**: add copilot sonnet startup fallback when catalog lags
- **contracts**: preserve workflow tool registration order
- **model-router**: remove duplicate Sonnet registry entries
- **pi-coding-agent**: type OAuth refresh lock result
- **gsd**: resolve copilot sonnet-5 model alias warnings
- **gsd**: keep projection bytes readable across mutation boundaries
- **bug-3**: Stale worktree cleanup exposes raw EACCES errors EACCES cleanup failures now provide ownership and permission remediation.
- **bug-2**: Write gate falsely reports that auto-mode is not running live and empty-path blocks now report auto-mode’s actual runtime state.
- **bug-1**: Write gate ignores degraded branch-mode isolation write and bash gates now use the session’s effective isolation mode.
- **gsd**: preserve projection mutation ordering
- **gsd**: restore plan drift diagnostic
- **contracts**: add gsd_decision_list/get and gsd_requirement_list/get to WORKFLOW_TOOL_CONTRACTS
- **types**: add includeSuperseded to DecisionQueryOpts interface
- resolve all 5 Codex adversarial review findings in PR #1613
- **gsd**: scope milestone planning to project state
- **issue**: Sticky isolationDegraded flag strands branch-mode milestone: hard-blocks /gsd auto after one failure, no recovery until process restart (#1692)
- **gsd**: reopen workflow DB for task summary lineage
- **gsd**: keep main-branch detection loud on a non-repo path
- **gsd**: surface projection artifact failures
- **gsd**: classify Windows projection lock contention
- **gsd**: keep discussion writes layout-aware
- **gsd**: recover branch isolation across auto runs
- retire unused legacy Cloud v1 products (#1695)
- **gsd**: keep branch entry idempotent on an unborn milestone branch
- **issue**: Branch isolation fails on a zero-commit repo: git branch -f milestone/<MID> <unbornBranch> → 'not a valid object name'
- **issue**: Windows: native projection root identity lock fails on 2nd+ acquisition, blocking plan-task/plan-slice renders
- **daemon**: retire legacy Cloud v1 runtime (#1687)
- **web**: retire hosted cloud mode (#1683)
- **gsd**: classify staged task summaries consistently
- **gsd**: repair liveness schema on v1.14 upgrade

### Changed

- **ci**: retrigger PR checks
- **gsd**: deepen projection delivery ownership
- **gsd**: own slice companion gate lifecycle
- **gsd**: register required schema features once
- **gsd**: centralize task summary projection writes

### Removed

- **cloud**: remove the unused legacy Cloud v1 agent, MCP gateway, and macOS monitor; this retired code is unrelated to the current `gsd-cloud` project

## [1.14.0] - 2026-08-10

### Added

- **gsd**: add state contract v1 projection (#1665)
- **pi-ai**: refresh MiniMax-M3 video input and adaptive thinking (#1573)

### Fixed

- **gsd**: hash actual guard inputs in block signatures (#1676)
- **gsd**: prevent persistent auto-mode wedges (#1673)
- **issue**: [Bug]: Symlinked .gsd project store breaks the closeout consistency gate — milestone merge fails with 'fatal: not a git repository' (#1670)
- **issue**: [Bug]: Auto-mode pause during unit setup leaks the milestone lease — same-process resume deadlocks against its own stale lease (#1669)
- **issue**: Auto-mode silent re-dispatch loop: refreshRecoveryDbForArtifact catch-all for non-whitelisted unit types is a no-op reported as success (#1663)
- **issue**: bug: parent-workspace host verification fans out to all child repos when task targets orchestration root (#1656)
- **issue**: Auto-mode permanently stuck: paused_session pins active-but-superseded milestone; resume path has no active-milestone check (auto.js:2059) (#1644)
- **issue**: evidence-xref blocking mismatch pauses without settling the Attempt, then pre-verification-dispatched routes into the publication boundary — unrecoverable execute-task re-dispatch loop (#1642)
- **issue**: v1.12.0 regression: auto-mode dispatches replan-task but no Unit manifest is registered (#1639)
- **issue**: gsd recover aborts: assessments base-snapshot identity (milestone/slice/task/scope) does not match PK (path) (#1638)
- **issue**: task-recovery-abort loop: predecessor abort check is a pure read with no escalation, and gsd_task_recovery_resume is hard-blocked in every auto unit scope (#1637)
- **issue**: Safety harness: false-positive "unexpected file change" on auto-generated files in .gsd/ or .gsd-state/ when GSD_STATE_DIR is set (#1636)

## [1.13.0] - 2026-08-08

### Added

- **gsd**: cut project state over to DB authority (#1627)

### Fixed

- **issue**: fix: forensics redactForGitHub misses OS username, workspace repo IDs, and doctor issue paths (#1633)
- **migrate**: slice completion guard + decision field extraction (fixes #1606, #1607) (#1611)
- **model-router**: add claude-sonnet-5 catalog entry; classify recon subagents as light (#1609)
- **gsd**: make auto mode complete a milestone end to end (#1605)
- **issue**: bug: dispatch-guard.js blocks research-slice/parallel-research sentinel — missing DB exemption (#1617)
- **issue**: roadmap-divergence reconciliation never converges when a slice is skipped (detector includes skipped slices, renderer omits them) (#1620)
- **issue**: Auto-mode silent re-dispatch loop: execute-task refreshRecoveryDbForArtifact is a read-only no-op, projection-drift stuck-recovery never advances state (#1624)
- **issue**: [Bug]: [drift-check] /gsd auto enters a two-state drift loop: disk-slice-id-divergence fix triggers roadmap-divergence (#1625)
- **issue**: bug: gsd_milestone_status does not return persisted dependsOn / milestone dependencies (#1602)
- **issue**: bug: `gsd extensions` throws ESYNC — lockSync called with unsupported `retries` option (v1.12.0) (#1599)
- **issue**: task-recovery-abort loop after verify timeout: gsd_task_recovery_resume requires a recoveryActionId that is never surfaced anywhere (#1597)
- **issue**: v1.12.0: passing gsd_task_complete verificationEvidence is not considered before blocking project-wide verification_commands (#1596)
- **issue**: [Bug]: SOURCE_PATHSPEC hardcodes literal ".gsd/**", never excludes tracked GSD bookkeeping files when .gsd is a symlink (always true) — causes stuck-loop on first execute-task verdict replay (#1595)
- **issue**: [Bug]: prompt-golden-fixtures Phase 2 reduction gate fails on macOS — prompt size is fixture-path-length sensitive (#1594)

## [1.12.0] - 2026-08-03

### Added

- add gsd update --models to refresh the model catalog without a full upgrade
- **web**: per-surface nav registry with host-supplied entries
- **gsd**: add forward import repair
- **gsd**: add crash-safe live import restore
- **gsd**: add pure restore assessment
- **gsd**: add typed authority cutover
- **gsd**: add authority recovery receipt schema
- **gsd**: route explicit recover through import application
- **gsd**: compose transactional legacy import application
- **gsd**: apply legacy import plans strictly
- **gsd**: compile legacy import preview
- **gsd**: add typed import transaction
- **gsd**: freeze import application contract
- **gsd**: fail close destructive recovery backups
- **gsd**: prove isolated legacy backup restore
- **gsd**: publish restart-safe legacy backups
- **gsd**: verify legacy backup snapshots independently
- **gsd**: create consistent legacy backup snapshots
- **gsd**: enforce verified backup preflight
- **gsd**: define verified legacy backup contract
- **gsd**: seal public legacy import preview
- **gsd**: classify exact legacy preview changes
- **gsd**: interpret supplemental legacy evidence
- **gsd**: interpret legacy GSD truth
- **gsd**: interpret captured legacy planning
- **gsd**: capture legacy import source bytes
- **gsd**: seal legacy import preview identity
- **gsd**: define legacy import corpus contract
- **gsd**: inject project runtime contract
- **web**: cloud mode + transport abstraction (ADR-047 WS-3) (#1504)
- **gsd-cloud**: implement cloud terminal channel in the daemon runtime (#1508)
- **gsd-cloud**: publish readiness, E2E harness, service install, live session events (#1499)
- **pi-ai**: add Grok (xAI) subscription OAuth provider
- **gsd**: enforce semantic shadow authority boundaries (#1480)
- **gsd**: make milestone lifecycle database-authoritative (#1476)
- **gsd**: enforce durable task recovery authority (#1451)
- **gsd**: cut task execution onto durable authority (#1447)
- **gsd**: adopt planning through replay-safe lifecycle operations (#1446)
- **gsd**: add transaction-bound lifecycle writers (#1442)
- **gsd**: add atomic domain operation boundary (#1438)
- **gsd**: add v35 projection and closeout schema foundation (#1437)
- **gsd**: add recovery evidence schema foundation (#1435)
- **gsd**: add durable conversation database foundation (#1430)
- **gsd**: add lifecycle database foundation (#1427)

### Fixed

- **mcp-server**: restore standalone npm installation (#1589)
- **gsd**: restore read-before-write contract wording in system.md
- **gsd**: fix Hard Rules assertion in system.md prompt
- **gsd**: restore DB guardrail and flat-phase docs in system.md prompt
- **gsd**: remove skills/skillFilter from agent-session-extensions (interface change)
- **gsd**: repair wire-format regression and de-duplicate sanitizeToolSchema (#1475)
- **gsd**: reduce prompt size via schema sanitization and prompt compression (#1475)
- **scripts**: exclude archived scripts from the test-gap audit inventory
- **cursor-cli**: stop classifying cursor-agent's prompt echo and thinking events as assistant text
- **cli**: type bareResourceLoaderOptions and assert RPC child survives startup
- **cli**: headless --bare kills the RPC child at startup — parseCliArgs rejects the forwarded flag
- **issue**: complete-slice closeout always find(1)s a legacy tasks/ dir that DB-authoritative projects never create
- **issue**: gsd_task_complete: parallel duplicate calls each trip fail-closed verification guard
- **verification-gate**: drop operand-shaped prose markers so flagless commands stay commands
- **issue**: verification-gate: prose Verify fields with shell metachars (; < >) plus leading command word misclassified as unsafe, suppressing task-plan-prose fallback -> false no-host-checks pause
- **bug-2**: upsertSlicePlanning silently succeeds when UPDATE affects zero rows upsertSlicePlanning asserts the UPDATE affected at least one row and throws GSD_STALE_STATE otherwise.
- **bug-1**: Milestone drift detector queries slices with DB ID instead of filesystem-canonical ID drift detector now unions slices across all milestone ids resolving to the same phase directory instead of only the DB row id.
- **issue**: Stuck-loop false positive: auto-loop hardcodes 'unit-break' in dispatch ledger, tripping Rule 1
- **test**: treat empty GSD_SMOKE_BINARY as unset
- **test**: preserve PATH executable for GSD_SMOKE_BINARY and document legacy fixture layout
- **ci**: unblock post-publish live regression verify
- **browser-tools**: normalize sharp module shape when caching the factory
- **issue**: [Bug]: error on pnpm build: Property 'default' does not exist on type 'typeof sharp'
- **build**: drop vestigial sharp paths mapping that breaks build:core
- **models**: distinguish HTTP errors from network failures in update --models
- **ci**: unblock model-catalog CI (source-grep gate + sharp dual-type resolution)
- **issue**: headless next counts deliberately-skipped unplanned milestones as projection drift
- **web**: guard selectNavItem href navigation for non-browser envs
- **ci**: type cached sharp as its default export, not the module namespace
- **ci**: bump sharp to ^0.35.2 to restore missing types export
- **web**: de-duplicate nav items by id and test resolveNavItems directly
- **build**: resolve sharp 0.35.0 types under NodeNext
- **ci**: repair broken pnpm lockfile duplicated postcss entries
- **web**: dedupe duplicate postcss@8.5.23 lockfile entries
- **issue**: [Feature]: Discover and enforce a project-local runtime contract before any subagent launches a business project
- **pi-ai**: restore lexicographic ZAI model ordering in generated catalog
- **issue**: [Bug]: daemon-spawned workflow MCP server and extension-owned server kill each other via PID-registry exclusivity
- **issue**: Make legacy import recovery database-authoritative and restart-safe
- **issue**: [Bug] ZAI provider model catalog is incomplete -- missing glm-4.5, glm-4.6, glm-5, glm-5.2
- **gsd**: classify request-time 'No API key' failures as fallback-eligible
- **issue**: gsd_task_complete: canonical completion path rejects escalation param, forcing reopen/replan handoff (#1528)
- **issue**: [Bug]: Missing GPT-5.6 models from Copilot provider (#1532)
- **gsd**: stop missing-task-plan recovery when the worktree projection is stale (#1523)
- **gsd**: plain-fs fallbacks for projection tree removal and managed-output history (#1522)
- **derive**: explicitly type empty Set<string> in loadProjectSequenceIds
- **doctor**: treat scaffold-only queued milestone dir as present, not orphan
- **derive**: promote in-sequence queued shells, not just draft-bearing ones
- **derive**: give phantom-only repos a recovery path instead of a false dep-block
- **derive**: don't let an earlier phantom queued-shell mask a later draft milestone
- **bug-2**: `doctor-runtime-checks.js:732` — doctor skips queued milestones entirely doctor now only skips queued milestones that have content files, reporting content-less phantoms as orphan_milestone_db.
- **bug-1**: `state/derive/from-db.js:130-136` — queued-shell promoted to active without content check added a `hasDraftContext` guard so content-less phantom queued-shells are no longer promoted to active.
- **gsd**: re-prove parent identity in projection copy fallback and reject symlinked .gsd root
- **gsd**: allow plain-fs directory fallback when the projection root does not exist yet
- **gsd**: harden projection copy fallback against no-op O_NOFOLLOW
- **gsd**: include rejected entry path in projection copy fallback error
- **gsd**: validate projection root before plain-fs directory fallback
- **gsd**: match native lock semantics in projection copy fallback
- **gsd**: fall back to plain-fs projection copies when native identity locks are unavailable
- **auto**: replace empty isIdle catch with workflow-logger warning
- **auto**: guard abortActiveUnitTurn with isIdle to avoid aborting idle turns
- **issue**: Auto-mode leaks SDK tasks in status:running on unit abort/re-dispatch (status bar shows ever-growing 'N running', e.g. 82)
- **native**: borrow Windows evidence path
- **native**: enrich Windows projection errors with the faulting path
- **gsd**: preserve active backup staging ownership
- **native**: preserve Windows root write access
- **ci**: align Node smoke with workspace floor
- **native**: enumerate share-held root through its handle on Windows
- **gsd**: converge database authority recovery
- **gsd-cloud**: launch workflow MCP server for cloud tools (#1514)
- **gsd**: converge database authority recovery
- **gsd**: harden live restore crash convergence
- **gsd**: block implicit projection imports
- **gsd**: prevent startup projection imports
- **gsd**: keep rendering projection-only
- **mcp**: tailor projectDir session error and add ask_user_questions to adapter surface
- **issue**: [Bug]: workflow adapter tools (gsd_status, gsd_roadmap, ...) not registered in gsd --mode mcp — cloud daemon session polling fails, /devices/<id>/app hangs on boot
- **issue**: Bug: session.currentMilestoneId stuck on parked milestone — dispatch mismatch guard fires permanently (shouldAdoptActiveMilestone ignores parked status) (#1502)
- **issue**: [Bug]: Blocking gate on slice-level hooks never finds the flat-phase slice-prefixed artifact (NN-SS-<ARTIFACT>.md) — false "missing required gate artifact" + cycle budget exhaustion (#1429)
- **issue**: renderRoadmapMarkdown emits trailing whitespace on empty Vision/After-this fields, causing doctor↔sync infinite loop
- **gsd**: guard sibling phase artifact scan with milestone dir matching
- **issue**: [Bug]: phase dir name divergence causes un-retryable stuck loop — S04-T02-SUMMARY.md written to stale 09-obg27g-… dir, verification checks 09-m009-obg27g-… dir
- **gsd**: classify hook rejections missing exit status as hook-content
- **gsd**: classify hook rejections when commit exit status is missing
- **gsd**: preserve hook-content failure class when merging multi-repo commit errors
- **daemon**: remove duplicate session:cancelled emit in evictSession
- **daemon**: emit session:cancelled when evicting paused sessions
- **daemon**: tear down bridge state when evicting a paused session
- **daemon**: retain event subscription on pause and stop evicted clients
- **daemon**: keep paused sessions interactive and reclaim them on shutdown
- **gsd**: skip task remediation retry after partial multi-repo commits
- **gsd**: classify commit hook rejections before transient git lock patterns
- classify transient git lock failures before hook-content
- **bug-3**: evidence validation errors omit recovery details validation errors now include accepted enum values and approved evidence roots.
- **bug-2**: browser evidence validation does not accept URL refs browser evidence now accepts http/https URL refs and explicit browser artifact paths.
- **bug-1**: run-uat prompt omits accepted evidence kinds documented all accepted evidence kinds and ref rules in run-uat-facing guidance.
- **issue**: execute-task post-task commit silently swallows deterministic pre-commit-hook failures, strands task work uncommitted
- **issue**: mcp_discover hangs when parallel stdio connections open concurrent trust dialogs
- **issue**: [Bug]: gsd-auto-orchestrator terminal/pause event leaves sessions table status='running'; /gsd auto deadlocks indefinitely
- **issue**: Allow a repaired task to resume after durable recovery abort
- **issue**: [Bug]: Why isn't it generating? 01-RESEARCH.md、01-01-UI-SPEC.md
- **issue**: fix(pi-tui): #677's scrollback-clamp guard only covers appendedLines=true; same-length reflow still duplicates a boundary line
- **gsd**: ignore completed unregistered legacy quality gates (#1481)
- **test**: import updateSliceProgressCache in auto-dashboard test
- **issue**: Dashboard ETA wildly off: estimateTimeRemaining mixes global units with current-milestone slice count
- **test**: nest milestone vision under planning in roadmap regression test
- **issue**: v1.11.0: gsd_task_complete re-renders verified ROADMAP.md from stale DB and silently removes remediation criteria
- **gsd**: make slice lifecycle operations atomic and replay-safe (#1474)
- **gsd**: enforce evidence-backed task recovery authority (#1470)
- **gsd**: resume isolated host verification safely (#1468)
- **gsd**: run verification recovery in fresh task attempts (#1466)
- **issue**: [Bug]: Background Agent() task becomes untraceable (TaskList/TaskOutput/TaskGet all report not-found) after compaction spawns a new claude process — orphaned old process keeps mutating the shared working tree unsupervised
- **gsd**: keep milestone leases alive during unit execution (#1461)
- **gsd**: resume tasks after repaired recovery aborts (#1459)
- **gsd**: recover attempts after failed dispatch (#1456)
- **gsd**: fail closed across workflow recovery (#1454)
- **cli**: let --help win over unknown-flag errors so `gsd --foo --help` still prints help
- **cli**: stop routing `auto` through subcommand passthrough so --model/--thinking parse correctly
- **issue**: Subagent --thinking medium is misparsed as the child prompt during gate evaluation
- **issue**: [Bug] Flat-phase migration rolls back because `.planning/` projection throws on `legacy-milestone-dir` layout (v1 only implements `flat-phases` writer)

### Changed

- remove audit-confirmed dead code and unused deps
- **scripts**: archive nine unreferenced one-off scripts
- **daemon**: defer discord.js loading until Discord is configured
- **drift**: cache milestone-path resolution across id aliases
- **migration**: single-pass exclusion of unplanned milestones from db scan
- **migration**: guard slice/task count decrements on delete() result
- drop committed .memtrace artifacts and ignore .memtrace/
- untrack generated .memtrace artifacts and gitignore .memtrace/
- **doctor**: drop redundant queued/hasContent guard in orphan DB-row check

## [1.11.0] - 2026-07-12

### Added

- **gsd**: add canonical database foundation (#1426)
- **gsd-cloud**: add macOS cloud monitor app and runtime telemetry (#1399)
- add workflow authority baseline gate (#1422)

### Fixed

- **issue**: [Feature]: Support using pi-llama-cpp for local models (#1425)
- **issue**: [Bug]: GPT-5.6 ships as the nonexistent bare `gpt-5.6` slug — the real routable models are gpt-5.6-sol/terra/luna (#1424)
- **issue**: fix(doctor): artifact_file_missing false positive for active-worktree artifacts; checkbox_db_status_divergence regression on plan-slice re-dispatch (#1420)
- **issue**: planning_subagents should support user-defined planning agents
- **issue**: auto-verification.js writes VERIFY.json to legacy tasks/ subdir in flat-phase projects
- **deps**: add missing @opengsd/engine-win32-x64-msvc to lockfile
- **gsd**: read doctor checkboxes from worktrees

## [1.10.0] - 2026-07-11

### Added

- **pi-ai**: add Meta Muse Spark 1.1 to the model catalog
- **gsd**: surface cacheRetention as a settable prompt-cache TTL preference
- **models**: add GPT-5.6 as a first-class model
- **models**: add Grok 4.5 as a first-class xAI model

### Fixed

- **ci**: allowlist skills loader boundary check
- **skills**: ignore installed gsd-core skills
- **bug-4**: Flat-phase migration keeps disposable __phases backups successful flat-phase migration now removes temporary `__phases` snapshots.
- **bug-3**: Flat-phase projects recreate empty milestones folders auto-start now bootstraps `phases/` and removes empty legacy `milestones/` scaffolds.
- **bug-2**: Doctor cannot fix stale renamed phases artifact rows doctor now treats renamed flat-phase files as repairable replacements.
- **bug-1**: Artifact paths keep placeholder milestone slug reconciled same-milestone flat artifact rows after final milestone title is stored.
- **issue**: GSD 1.9.0: persistent checkbox_db_status_divergence with duplicate bare/suffixed flat-phase projections
- **issue**: [Bug]: Orphaned MCP servers busy-loop at ~100% CPU for hours (SIGTERM-proof) — orphan cleanup from #758/#783 can't fire because the event loop is blocked
- **gsd-cloud**: cover runtime lock cleanup window
- **bug-2**: Command-context guard accepts partial contexts tightened the loop guard to require cmdCtx.newSession.
- **bug-1**: Re-entry command context can lack newSession guarded direct and hook session creation when cmdCtx lacks newSession.
- **gsd-cloud**: serialize background runtime starts
- **gsd-cloud**: canonicalize and track runtime state
- **gsd-cloud**: harden background runtime lifecycle
- **gsd-cloud**: keep project runtime connected in background
- **issue**: Packaged standalone web host: CJS chunk uses import.meta.url, fails to load on every /api request
- **gsd**: latch failed wakeup continuations
- **gsd**: surface conditional tool schema failures
- **issue**: [Bug]: compat marker-key mismatch still fires whole-tree re-import walks at every dispatch; writer/checker key derivation unshared, poisoned markers never healed (follow-up to #1292)
- **issue**: ask_user_questions: options column is truncated with +N lines hidden and not scrollable (side-by-side preview path)
- **issue**: `language` preference in PREFERENCES.md ignored on guided-flow discuss paths (discuss-milestone, discuss-slice)
- **issue**: [Bug]: `gsd headless verdict` never detects its own completion — terminal notifies match no classifier prefix, so every invocation pays the full idle timeout (or hangs under `--timeout 0`)
- **issue**: [Bug]: headless slash-command assembly loses argv quoting — multi-word flag values split into bare words, so `verdict pass --rationale "..."` still fails after #1301
- **issue**: auto blocked by roadmap-divergence oscillation: completed + active milestones sharing same phase dir both enter reconciler
- **issue**: [npm package bug] integrations/hermes/plugin.yaml is missing from npm package, breaking `gsd hermes install`
- **bug-2**: Validation reads phase directory as a file File discovery now ignores directory entries and validate-milestone instructions forbid reading phase directories as files.
- **bug-1**: Child dispatcher cannot resolve GSD dependencies Allowed `NODE_PATH` through the exec sandbox so child Node runtimes can resolve parent GSD dependencies.
- **issue**: Model fallback not triggered for "abort" / "unknown" provider errors
- **build**: split zero-tool pseudo-tool-call detection from error classification
- **build**: drop redundant pseudo-tool-call comparison in zero-tool guard
- **bug-2**: gsd zero-tool guard misdiagnoses pseudo-tool-call text labeled zero-tool pseudo-tool-call text as serialization drift with an operator-visible snippet.
- **bug-1**: pi-ai does not handle GLM/Z.ai text-serialized tool calls parsed Z.ai text-serialized tool-call output into a real tool call.
- **compaction**: carry degenerate chunk forward instead of breaking the loop
- **compaction**: stop chunked summarization after a skipped middle chunk
- **gsd**: stop treating forensics user prompt as context injection
- **gsd**: guard legacy injection dedupe against false positives; share sentinel via constants
- **gsd**: dedupe legacy context injections and import shared sentinel
- **gsd**: store integration-branch META outside milestones/<MID>/ so it can't poison layout detection
- **issue**: Allow projects to configure read-only subagent dispatch for planning units
- **bug-2**: rm -f is incorrectly classified as recursive delete tightened recursive rm detection to require recursive flags, not force-only flags.
- **bug-1**: Auto-mode pauses before destructive confirmation dialog appears deferred destructive confirmation pause so auto-mode can ask the user first.
- **issue**: Skill loading instructions cause agents to construct paths instead of using <available_skills> location field
- **gsd**: store integration-branch META outside milestones/<MID>/ so it can't poison layout detection
- **gsd**: slice-qualify replan blocker summary scan + regression tests
- **gsd**: slice-qualify reactive-execute recovery summary check
- **issue**: Flat-phase task summaries collide across slices

### Changed

- **agent-core**: pin compaction summarization reasoning to low, bound degenerate-chunk retry
- **gsd**: filter superseded context injections from provider payload
- **gsd**: stop advertising alias tool schemas on model-facing surfaces
- **gsd**: cap execute-task and discuss-slice inlined context; provider-aware budgets
- **gsd**: quantize observation-mask boundary and drop wasted OAuth cache breakpoint
- **gsd**: stop advertising alias tool schemas on model-facing surfaces

### Added

- **models**: add GPT-5.6 as a first-class model for the OpenAI and OpenAI Codex providers (catalog, xhigh reasoning, routing tiers, cost tables)

## [1.9.0] - 2026-07-08

### Added

- **gsd**: add task rework briefs

### Fixed

- **skills**: omit legacy gsd-core v1 skills without hiding unrelated installed skills
- **gsd**: only persist rework resolutions that satisfy the evidence gate
- **gsd**: keep rework blocking gate intact on save and rollback
- **gsd**: serialize write-gate snapshot read-merge-write across processes
- **gsd**: reject path-traversal keys in compat marker projections
- **issue**: [Bug]: claude-code provider re-sends byte-identical duplicate image blocks every turn (no dedup in `extractImageBlocksFromContext`), inflating the request
- **gsd**: invalidate derive cache when milestone lock env flips
- **gsd**: claim commands with BEGIN IMMEDIATE to avoid WAL snapshot race
- **gsd-db**: make saveGateResult verdict and ledger write atomic
- **gsd-db**: stamp completed_at for all complete-aliases in insertTask
- **gsd**: recognize closed alias in skipSliceCascade guard
- **deps**: keep ajv as a runtime dependency for browser_extract
- **gsd**: preserve out-of-scope task status during scoped import
- **gsd**: scope external-edit re-import status authority to drifted entities
- **ci**: wire mac-tools screenshot test into integration suite and audit matrix
- **gsd**: close workflow DB before migration restore replaces gsd.db
- **gsd-db**: refuse newer-schema DBs and guard the fresh-install stamp
- **gsd-db**: treat empty schema_version table as version 0
- **issue**: [Bug]: `mac_screenshot` returns full-resolution image blocks with no downscale cap, unlike browser screenshots (≤1568px) and the read tool
- **issue**: [Bug]: Interrupted web_search turn persists an orphaned server_tool_use → 400 "without a corresponding web_search_tool_result block" on replay
- **cloud**: time out hung gateway requests in pairing and device flow
- **web**: run no-auth interlock before stale instance cleanup
- **web**: refuse --no-auth on non-loopback hosts without explicit override
- **bug-1**: Collapsed milestone state warnings are not actionable replaced the collapsed “not discussable” warning with actionable missing, complete, and parked milestone messages.
- **release**: build and test-align gsd-cloud in build:core
- **dispatch**: resolve discuss/context checks against session worktree
- **bug-4**: Flat-phase render leaves stale artifact rows stale flat-phase artifact rows are pruned and flat task planning renders slice PLAN only.
- **bug-3**: Flat-phase migration deletes phases without backup migration backs up existing phases projection before deleting it.
- **bug-2**: Legacy migration detection treats anchor dirs as content legacy migration detection ignores anchor runtime scaffolding.
- **bug-1**: Anchors are written into legacy milestone directories phase anchors now write to runtime state instead of legacy milestone directories.
- **bug-2**: Verification evidence lookup ignores gsd_exec tool runs evidence collection now matches `gsd_exec` runtime-purpose verification labels against sandboxed tool runs.
- **bug-1**: Dispatch validation mismatches bare and suffixed milestone IDs dispatch now treats bare and suffixed milestone IDs for the same ordinal as one active session scope.
- **issue**: bug: renderAssessmentFromDb writes flat-phase filename into legacy-layout slices/SID/ dir, breaking reassess-roadmap verification
- check worktree and project root for pre-planning CONTEXT
- **bug-2**: Worktree sync omits flat-phase discuss artifacts Worktree projection now copies flat-phase CONTEXT and DISCUSSION artifacts before dispatch.
- **bug-1**: Dispatch checks missing worktree CONTEXT and re-interviews user Pre-planning dispatch now checks project-root CONTEXT before re-dispatching discuss-milestone.
- **issue**: [Feature]: Claude Sonnet 5 missing from AWS Bedrock model registry (present for Anthropic-direct only)
- **issue**: [Bug]: post-execution import check blocks task completion on Convex `_generated/` imports (generated code absent on disk), pausing auto-mode
- **evidence-cross-ref**: exclude command extensions when exact matches exist
- **issue**: [Bug]: evidence-xref safety pause fires between task-complete marking and the deferred commit, stranding finished work — resume then adopts it into an unattributed commit
- **headless**: stop /gsd queue hub notice from tripping the blocked dead-end classifier
- **issue**: [Bug]: marker-key mismatch triggers repeated whole-tree re-imports + leaked `.gsd-backups/migrate-*` dirs — reproduced on a real (non-symlinked) `.gsd`
- **issue**: [Bug]: `new-milestone --auto` exits `Status: complete` after planning without chaining into execution
- **issue**: [Bug]: md-importer re-import rewrites slice `completed_at` to import time — tasks are preserve-guarded (#1222/#1228), slices and milestones are not
- **issue**: [Bug]: During `/gsd discuss`, the agent's clarifying/explanatory replies are dropped — the user sees only the elicitation popups
- **issue**: [Bug]: `gsd headless verdict pass --rationale "..."` unusable — headless argv parser silently swallows unrecognized flags before slash-command assembly
- **issue**: [Bug]: A task-less (sketch) slice acquires a phantom "Plan NN" task after a `.planning` projection round-trip, causing auto-mode to skip planning
- **headless**: do not treat queue hub picker guidance as terminal
- **issue**: [Bug]: `--print` mode discards `process.exitCode` set by commands/extensions — unconditional `process.exit(0)` after `runPrintMode`
- **issue**: [Bug]: headless auto/next idles forever when a queued pre-planning milestone routes to an interactive menu

### Changed

- **web**: delete unused chart.tsx and recharts
- **deps**: move ajv to devDependencies
- **daemon**: dedupe @anthropic-ai/sdk to ^0.91.1
- **deps**: override hono to >=4.12.25
- **gsd**: batch plan-v2 task queries and skip unchanged graph writes
- **gsd**: open the worker DB once per parallel-monitor tick
- **gsd**: batch parallel-eligibility task queries
- **gsd**: extract migrate execution service
- **gsd**: extract migrate planning service
- **gsd**: extract migrate presentation helpers

### Removed

- restore "did not start:" dead-end classifier (undo 68b6938b)

## [1.8.1] - 2026-07-06

### Fixed

- **issue**: unregistered-milestone false positive: flat-phase ID extractor derives bare M### from descriptive slug, missing suffixed DB row (M###-abcdef) (#1282)
- **issue**: [Bug] reconcile triggers mass re-projection of all historical PLAN.md files, resetting completed task checkboxes to unchecked (#1279)
- **issue**: [Bug]: `migrateHierarchyToDb` imports a `[sketch]` slice's stub PLAN tasks as real DB rows, flipping planning→executing
- **issue**: [Bug]: `sketchFlagHandler` clears `is_sketch` on mere PLAN-file existence, including a stub or leftover PLAN

### Changed

- **doctor**: extract state checks
- **doctor**: extract history and workspace checks

## [1.7.0] - 2026-07-06

### Added

- **cloud**: add device-flow login to daemon + @opengsd/gsd-cloud agent (#1278)

### Fixed

- **issue**: [Bug]: Unattended `gsd headless auto` has no resumer for the parallel/slice_parallel worker pause signal → terminal exit 10 after the first unit
- **issue**: complete-slice's reopen reason never reaches the re-dispatched execute-task (follow-up to #1225)
- **issue**: [Feature Request]: gsd-browser daemon has no automatic teardown — orphaned Chrome process survives session/task completion

## [1.6.0] - 2026-07-05

### Added

- **skills**: load .claude/skills into the catalog (mirror Claude Code)

### Fixed

- **gsd**: block roadmap UAT fallback when DB has non-complete slices
- **issue**: [Bug]: hook / supervisor / reactive-subagent `model` object form silently ignores its `thinking` sub-field
- **gsd**: preserve uat fallback outside dispatch core
- **issue**: [Bug]: auto-mode declares "All milestones complete" despite FAIL UAT, an undispatched artifact-driven UAT backfilled as PASS, and a no-artifact validate-milestone (M030 forensics)
- **issue**: [Bug]: auto-start's DB gate only checks that the database opened, not that it is writable, so a read-only handle passes and fails minutes later with an opaque error
- **issue**: Post-unit hook gate ignores valid artifacts in .gsd/phases layout
- **issue**: Forensics Report — Projection Sync Ghost-SHA in gsd-pi
- **gsd**: keep lost-dispatch gate refund unconditional to preserve real-run budget
- **gsd**: gate lost-dispatch refund only when cycle budget exhausted
- **issue**: [Bug]: a blocking post-unit hook gate spends its retry cycle at dispatch, so a hook whose dispatch is lost on resume hard-blocks on the first miss with no retry
- reclamp thinking level after supervisor model swap
- **gsd**: guard timeout recovery supervisor swap on in-flight tools
- **gsd**: log supervisor model-set failures instead of an empty catch
- **gsd**: check setModel return in hook dispatch fallback loop
- **gsd**: honor auto_supervisor.model fallbacks on supervisor interventions (#1229)
- **gsd**: reject empty-string model fields in sanitizeModelField
- **gsd**: honor blocked-model skips on manual hook path + validate supervisor model
- **gsd**: narrow resolveAutoSupervisorConfig return type to normalized model
- **gsd**: stop post-unit hook sidecar from overriding fallback model selection
- **issue**: Hook and singleton model fields silently ignore fallbacks[] — a transient provider trip hard-fails (and can pause) an auto-mode run
- **issue**: [Bug]: `resolveGsdPathContract` opens the workflow DB through an unresolved `.gsd` symlink, causing a wrong SQLite journal mode and `SQLITE_READONLY_DBMOVED` on WSL
- **issue**: [Bug]: On WSL with a symlinked `.gsd`, artifact verification builds a broken `../../…/home/…` path and reports a false "artifact not found on disk"
- **issue**: [Bug]: `reconcileMergedMilestonesFromJournal` runs unguarded DB writes during auto-start bootstrap while its sibling reconciler is wrapped and warns
- **auto**: clear leaked s.active when auto-start fails before the loop
- **issue**: [Bug]: post-unit gate block message names the hook's trigger unit, not the just-completed unit, making the block confusing to triage
- **issue**: [Bug]: the pending post-unit hook dispatch is not persisted, so on pause/resume a restored active hook is charged against the next unrelated unit and blocks it
- **gsd**: normalize named-parameter key prefixes in db adapter
- **issue**: [Bug]: A telemetry-only `uok-kernel-enter` audit write aborts `/gsd auto` entirely when the DB handle is not writable
- **issue**: [Bug]: an exception during auto-start bypasses `cleanupAfterLoopExit`, leaking `s.active` and the auto lock so every later `/gsd auto` silently no-ops until restart
- **issue**: gsd-browser daemon has no way to pass extra Chrome launch flags (e.g. --no-sandbox), so it cannot start in containers without unprivileged user namespaces
- **issue**: complete-slice's full-suite gate reopens a task without surfacing why, causing an infinite execute-task ↔ complete-slice loop
- **gsd**: resolve flat-phase task summaries when stray slices dir exists
- **gsd**: gate missing-summary downgrade on legacy tasks/ dir, not slice layout (#1222)
- **gsd**: unify roadmapless ID realignment and lock it with a test
- **gsd-db**: clear completion metadata when re-import sets pending status
- **pi-coding-agent**: rank foreign skills below bundled GSD to stop shadowing
- **gsd**: align roadmap exclusion and bare phase dir resolution
- **gsd**: resolve flat-phase task summaries at phase root when tasks/ exists
- **issue**: [Bug]: execute-task completion lost-update — gsd_task_complete succeeds but the tasks row reverts to pending; auto-mode hard-stops "state did not advance" after the first execute-task
- **pi-coding-agent**: load bundled GSD skills before claude-project
- **gsd**: align suffixed flat-phase projections
- **issue**: fix(auto): stuck-artifact recovery declares checkbox↔DB task divergence fatal instead of promoting — execute-task hard-stops "state did not advance" forever
- **issue**: [Bug]: CODEBASE.md timestamp rewritten continuously when file count > maxFiles
- **issue**: ask_user_questions: overflow text shows +N lines hidden with no way to scroll/expand
- **gsd**: require all tasks closed for open-slice reopen desync path
- **issue**: PREFERENCES.md language setting not injected into agent system prompt
- **issue**: [Bug]: Orchestrator state desync: Forced re-planning after UAT abort fails because previous tasks remain marked as "complete" in DB
- clean up migrate backup immediately after cpSync restore
- **issue**: Flat-phase migration leaks a .gsd-backups/migrate-<ts>/ on every session_start when verification fails (rollback does not clean the backup; gate re-fires unconditionally)
- **issue**: Flat-phase task artifact verification incorrectly expects summaries under tasks/
- **issue**: [Bug]: tool-loop-guard triggers false positives during productive iterative debugging (local models)
- **issue**: Make tool-call loop guard thresholds configurable
- **issue**: open-gsd-hermes plugin uses Content-Length MCP protocol but gsd-mcp-server expects NDJSON — gsd_execute hangs indefinitely
- **issue**: [Bug]: GSD system prompt still injects legacy `.gsd/milestones/.../tasks/T##-PLAN.md` layout after flat-phase migration
- **issue**: bug: renderAssessmentFromDb writes to slices/SID/ for flat-phase milestones, causing reassess-roadmap verification to fail
- **issue**: open-gsd-hermes plugin /gsd auto times out — GSD_CLI_PATH=gsd resolves to non-existent project-relative path
- skip stale-artifact repair when row path exists on disk
- **bug-2**: Doctor stale-artifact repair uses the wrong layout direction doctor repair now prunes stale post-migration `milestones/` rows in the flat-phase direction.
- **bug-1**: Flat-phase migration leaves legacy artifact rows orphaned flat-phase migration now prunes legacy `milestones/` artifact rows after successful flat render verification.
- **gsd**: narrow projection rebuild dirty guard
- **gsd**: unify milestone merge project root across guard and rebuild
- **gsd**: satisfy catch diagnostics in projection guard
- **gsd**: detect ignored restored projection edits
- **gsd**: preserve restored projection edits after merge
- **test**: make session header cwd test Windows-portable
- **git**: gate branch redirection to leftover task branches, honor getMainBranch()
- **git**: start workflow and quick-task branches from main, not HEAD

### Changed

- **gsd**: extract uat dispatch discovery
- **daemon**: split orchestrator agent loop
- **daemon**: extract orchestrator tool execution
- **uok**: scope audit degradation to kernel workspace
- **browser-tools**: abort pending daemon starts on close
- **browser-tools**: guard managed daemon connection lifecycle
- **worktree**: centralize changed scan
- **worktree**: isolate CLI create entry
- **worktree**: centralize changed scan
- **worktree**: isolate CLI create entry
- **worktree**: extract CLI status formatting
- **worktree**: isolate CLI flag planning
- **worktree**: centralize CLI session entry
- **worktree**: extract CLI status calculations
- **gsd**: route slice renderers through target paths
- **gsd**: centralize slice projection targets
- **gsd**: share milestone scope targets
- **gsd**: reuse milestone artifact target helper
- **gsd**: centralize milestone projection targets
- **gsd**: use layout-aware roadmap regeneration paths
- **gsd**: reuse task summary resolver in drift checks
- **gsd**: centralize task summary projection paths
- **release**: sync hermes plugin version
- **skills**: unify skill-directory lists into shared taxonomy
- **pkg**: sync vendored export-html template.js with its source
- **gsd**: unify db state phase returns
- **gsd**: centralize db state construction
- **gsd**: extract already-merged merge cleanup
- **gsd**: extract merge integration branch prep
- **gsd**: extract merge db readiness
- **gsd**: extract merge pre-teardown guard
- **gsd**: extract milestone merge message
- **gsd**: extract milestone branch head reconciliation
- **gsd**: extract milestone merge cleanup
- **gsd**: extract merge code-change safety
- **gsd**: extract pre-merge stash handling
- **gsd**: extract milestone directory shelter
- **gsd**: extract auto-worktree merge module
- **gsd**: extract auto-worktree runtime helpers
- **gsd**: extract auto-worktree sync module
- **gsd**: extract auto-worktree teardown module
- **gsd**: extract auto-worktree creation module
- **gsd**: extract auto-worktree entry path module
- **gsd**: extract auto-worktree session registry
- **gsd**: extract auto-worktree branch lifecycle
- **gsd**: extract auto-worktree conflict policy
- **gsd**: remove most runtime auto-worktree barrel imports
- **gsd**: remove integration auto-worktree barrel imports
- **gsd**: remove non-integration auto-worktree barrel imports
- **gsd**: narrow auto-worktree utility test seams
- **gsd**: narrow lifecycle helper test seams
- **gsd**: narrow worktree sync test seams
- **gsd**: narrow merge worktree test seams
- **gsd**: centralize workflow readiness model context
- **gsd**: align active db reads with status vocabulary
- **gsd**: model conditional unit prompt templates
- **gsd**: centralize merge transaction adapter

## [1.5.0] - 2026-07-02

### Added

- **hermes**: add /gsd new-milestone command for chat-driven milestone creation (#1162)
- **gsd**: make CODEBASE.md workspace-aware in parent mode
- **gsd**: doctor probe + validation for parent-workspace repos
- **gsd**: surface per-repo git health in /gsd status + document limits
- **gsd**: wire repository assignment into slice/task planning
- **gsd**: add parent-workspace discovery UX + document nested-only layout
- **provider**: add Cursor Agent provider
- **gsd**: make workspace.mode parent behavioral (mode contract)

### Fixed

- **issue**: [Bug]: External-state migration re-fires on an already-migrated project when its `.gsd` symlink is replaced by a real directory, and can overwrite newer external state
- **issue**: [Bug]: On WSL/`/mnt/c`, external-state migration hard-fails because the `.gsd` rename's copy-fallback matches only EPERM/EBUSY, not the EACCES that DrvFs reports for the same file lock
- reject negated verification results and detect baseline untracked edits
- **bug-3**: Root-write-leak guard fires on tracked generated artifacts root-write-leak guard now ignores tracked root modifications and only flags new untracked files.
- **bug-2**: Doctor cannot heal artifact and DB status divergence doctor now repairs valid task SUMMARY/DB completion divergence.
- **bug-1**: stopAuto interrupts task completion DB flush checkpointed the workflow DB before root-write-leak stop termination.
- **test**: emit message_start so timed_out interview-close test asserts the abort
- **doctor**: route stale-phase artifact prune through Single Writer
- **test**: hoist askUserQuestionsRequest fixture to module scope
- **schedule-wakeup**: key interactive wakeups by base path
- **mcp-server**: treat ask_user_questions client abort as a clean cancellation
- **hermes**: escalate to kill when milestone cancel times out
- **gsd**: require task files when legacy tasks are outside <tasks> block
- **issue**: [Bug]: interview form stays interactive after its elicitation expires — answers submitted to the dead form are silently discarded
- **bug-2**: wakeups orphaned when the unit result is not "completed" Non-completed runUnit outcomes now clear pending wakeups to prevent stale replay.
- **bug-1**: tool advertised globally, functional only inside a live auto-mode unit (feature gap) ScheduleWakeup now schedules an interactive host timer outside auto-mode.
- **issue**: bug: doctor artifact_file_missing uses wrong base path (../../../ leakage) + stale phases/ rows not pruned
- **issue**: [Bug]: plan-slice stuck-loop retries 3+ times with artifact-verification-retry when task plans use flat-phase layout
- **issue**: [Bug]: ask_user_questions elicitation expires at the MCP SDK's hidden 60s default instead of the declared 10-minute ELICIT_TIMEOUT_MS, cutting off users mid-answer
- **issue**: [Bug]: Session JSONL header cwd never updated after worktree chdir, all auto-mode sessions show project root
- **hermes**: treat exit 10 as terminal when milestone stdout closes
- **hermes**: include title in blocker notification text
- **hermes**: supervised milestone timeout and completion summary
- **hermes**: handle milestone stream blockers and confirm replies correctly
- **hermes**: milestone stream init, reply routing, and supervised blockers
- **bug-4**: MCP server starts without project cwd Project-scoped MCP calls now start the server in the project cwd.
- **bug-3**: RPC mode flag is passed twice Session managers no longer pass a duplicate RPC mode flag.
- **bug-2**: `execute()` lacks version-check fallback `execute()` retries `gsd_execute` with version checks disabled after `GsdVersionError`.
- **bug-1**: MCP message reads can block forever MCP message reads now time out and reset the stalled server process.
- **hermes**: support directory plugin loading
- **bug-4**: Failed migration recovery leaves orphaned .gsd.migrating recovery now clears orphaned `.gsd.migrating` when current real `.gsd` validates intact.
- **bug-3**: Bootstrap hides failed migration and runs mismatched layout bootstrap now rethrows required flat-phase migration failures instead of continuing in a mismatched layout.
- **bug-1**: Flat-phase migration verifies stale folder contents migration now pre-cleans stale phases and verifies expected rendered phase dirs instead of total directory count.
- **bug-3**: run dirty-worktree quarantine after submodule/nested-git rescue
- honor removeWorktree false return in remaining callers
- skip teardown rmSync fallback when quarantine preserves worktree
- **bug-3**: Failed recovery destructively deletes isolated worktrees dirty worktrees are quarantined before forced removal, preserving uncommitted source changes.
- **bug-2**: Auto-recovery corrupts existing .gsd artifacts recursive sync skips file/directory type collisions so existing SUMMARY/ASSESSMENT files are not replaced by directories.
- **bug-1**: Strict validation lanes allow generic write/bash tools validate-milestone now uses a workflow-only tool surface and blocks manual artifact write/bash bypasses.
- **issue**: [Bug]: per-tool durations in a finished claude-code turn show descending turn-elapsed times because synthetic toolcall_end is skipped once the message builder is cleared
- **issue**: exclude output tokens from context-fill accounting (#1149)
- **issue**: [Bug]: finished claude-code turn renders its tool-call list twice — orphaned tool components are re-added without dedup at message-end rebuild
- **issue**: [Bug]: Context-fill counter reads a short claude-code turn as 853k–2.9M tokens (up to 230% of a 1M window) and triggers a compaction that then finds no history to summarize
- **ci**: pin checkout to GITHUB_SHA instead of fetched ref tip
- **gsd**: preserve harnessAbort until explicit recovery or rerun
- **gsd**: only record harness aborts for truncation signals, not product tool failures
- **issue**: [Bug]: a UAT/gate evaluation truncated by a GSD tool/harness failure is recorded as a genuine product FAIL, so auto-mode advances instead of re-running — no signal distinguishes tool-abort from product-fail at save time
- **gsd**: use native roadmap parser for plan-milestone slice count
- **gsd**: route plan-milestone verification through scope path resolver
- **gsd**: allow discuss handoff without open database
- **bug-3**: Milestone insert result is ignored during recovery Missing-row recovery now honors a successful `insertMilestone` result before follow-up reads.
- **bug-2**: DB-unavailable handoff recovery reports success DB-unavailable handoff recovery now blocks auto-start instead of reporting success.
- **bug-1**: Flat-phase context lookup uses legacy milestone path Flat-phase CONTEXT paths are now resolved through layout-aware milestone scope paths.
- **gsd**: keep single-repo CODEBASE.md dir order byte-identical
- **gsd**: include workspace config in codebase map freshness cache key
- **gsd**: split directory groups by repo in workspace codebase maps
- **gsd**: propagate workspace registry errors in codebase map generation
- **gsd**: prevent duplicate repo headings and stale repo labels in CODEBASE.md
- **gsd**: correct workspace file enumeration excludes, truncation, and maxFiles fairness
- **deps**: cap protobufjs override to 7.x line
- **gsd**: scope implicit project repo to worktree
- **plan-task**: honor targetRepositories for path scope in worktrees
- **gsd**: scope plan-task path validation to active worktree
- **gsd**: remove duplicate cross-axis preference warning
- **gsd**: point missing CONTEXT recovery to /gsd discuss
- **issue**: bug: doctor --repair silently skips user-authored CONTEXT/RESEARCH artifacts, leaves blocking ERROR
- **doctor**: use GIT_NO_PROMPT_ENV for workspace repo toplevel probe
- **gsd**: reuse isRepositoryDirty for per-repo status checks
- **issue**: bug: preferences validator rejects remote_questions: false with misleading error
- **plan-task**: inherit slice default repos and re-read task inside transaction
- **issue**: [Bug]: dispatch rule named "uat-verdict-gate (non-PASS blocks progression)" never blocks progression — the name asserts a control-flow guarantee the body does not implement
- **issue**: [Bug]: milestone-validation prompt is never fed persisted slice-level Q3/Q4 gate flag findings, so closeout's enforcing gate is blind to the requirement/security flags it exists to reconcile
- **issue**: [Bug]: UAT NEEDS-HUMAN checks leave no durable follow-up marker, so a PASS-with-NEEDS-HUMAN sign-off obligation is silently dropped
- **gsd**: correct targetRepositories omit guidance in repo registry prompt
- **plan-task**: persist resolved slice default target repositories
- **gsd**: validate targetRepositories in handlePlanTask
- **issue**: [Bug]: auto-mode "requires discussion" pause banner hides that the just-closed slice's UAT verdict was non-PASS
- **issue**: [Bug]: slice PLAN.md renders a `flag` quality-gate verdict byte-identically to `pass`, dropping the concern signal the TUI displays as a warning
- **gsd**: exempt browser automation tools from arg-independent loop cap
- **issue**: [Bug]: `/gsd prefs` wizard omits `per_unit_cost_cap_usd`, so the per-unit cost cap can only be changed by hand-editing PREFERENCES.md
- **issue**: [Bug]: plan-slice verification false-negatives when completed tasks lack T##-PLAN.md — getSliceTasks returns all tasks but only SUMMARY.md exists for completed ones
- resolve profile per-phase models as synthesized routing when tier_models are unpinned
- **prefs-wizard**: correct flat-rate routing default hint after opt-out flip
- scope skipProfileDefaults to explicit model detection only
- **bug-2**: Flat-rate providers silently block synthesized dynamic routing synthesized dynamic routing now runs for flat-rate providers unless explicitly opted out.
- **bug-1**: Profile defaults are treated as explicit model selections profile-derived model defaults are skipped during explicit model detection.
- **provider**: harden cursor agent auth and streaming
- **gsd**: align turn commit defaults with mode-aware repository targets

### Changed

- **gsd**: declare unit prompt templates
- **gsd**: rename lifecycle merge seam
- ignore local .worktrees/ directory
- **gsd**: fold guarded merge into lifecycle exit
- **gsd**: centralize guarded milestone merge
- apply audit fixes 009-017

## [1.4.0] - 2026-07-01

### Added

- **models**: add Claude Sonnet 5
- add Hermes plugin installer
- **compat**: report .planning/ drift in /gsd sync and doctor
- **compat**: project to .planning/ inside renderAllFromDb
- **compat**: add external-planning-edit drift handler
- **compat**: add DB → .planning/ projection writer
- **compat**: extract .planning/ layout detector
- **compat**: extend marker schema 1→2 with planning field
- **compat**: add compat-health check to /gsd doctor
- **compat**: add /gsd sync command
- **compat**: refresh .gsd/.compat.json on every projection write
- **compat**: register external-markdown-edit in DRIFT_REGISTRY
- **compat**: add external-markdown-edit drift handler
- **compat**: add .gsd/.compat.json marker module
- **layout**: startup auto-migration nested → flat-phase
- **layout**: importer walks .gsd/phases/ flat-phase structure
- **layout**: renderer emits flat-phase paths + tasks as checkboxes
- **layout**: route path resolvers through layout-policy
- **layout**: add flat-phase layout-policy module
- **visualizer**: show memory store entries
- **gsd**: add 43 prompt-driven workflows for exploration, review, and project management
- gsd read --json CLI and Hermes memory provider
- **hermes**: cron headless and credential passthrough
- **mcp-server**: add gsd_cancel_by_project tool
- **hermes**: supervisor FSM and /gsd slash router
- **hermes**: pre_llm_call snapshot injection
- **hermes**: gsd-mcp-server sidecar MCP client
- **hermes**: tiered project binding resolver
- **hermes**: scaffold open-gsd-hermes plugin package

### Fixed

- **gsd**: resolve write-gate snapshots from project root in worktrees
- **doctor**: report missing artifact files
- **issue**: [Bug]: `/gsd doctor` has no probe for a never-built or desynced `memories_fts` index, so memory search silently degrades to a LIKE fallback
- **issue**: [Bug]: The per-tool loop guard accumulates a tool's count across the entire auto unit with no progress signal, blocking a legitimately progressing tool-heavy unit
- **issue**: [Bug]: `gsd_exec` is capped at 6 calls per unit by the tool-loop guard while equivalent execution tools get 15, blocking legitimate tool-heavy `/gsd auto` units
- **gsd**: read PLAN task checkboxes from the <tasks> block via parsePlan
- **gsd**: guard checkbox DB check so query failures never block doctor
- **issue**: [Bug]: Harness tool-loop-guard blocks are counted as tool-schema validation failures, tripping the consecutive-failure breaker and aborting the auto unit
- **gsd**: run checkbox DB check outside projection drift try/catch
- **gsd**: isolate missing task-plan recovery retry counter from pre-exec
- **issue**: [Bug]: `/gsd doctor` never compares ROADMAP/PLAN checkbox state against authoritative DB status, so DB↔projection divergence is reported as "no problems"
- **issue**: [Bug]: The "recover missing task plan → plan-slice" auto-dispatch rule re-dispatches `plan-slice` with no retry counter, allowing an uncounted regenerate loop
- **issue**: [Bug]: `writeReactiveExecuteBlocker` force-flips a `deferred` task to complete/skipped because it exempts only `isClosedStatus`, not `isInactiveStatus`
- **issue**: [Bug]: In `/gsd auto`, the tool-loop-guard block tells the model to "respond to the user in text" — but there is no user, so it induces the repeat that aborts the unit
- **issue**: [Bug]: Read-only navigation tools (`ls`/`glob`/`grep`/`find`/`search_and_read`) are capped at 15 by the loop guard, risking false-positive blocks on legitimate exploration
- **gsd**: only clear sketch flag after slice plan sync succeeds
- **gsd**: preserve sketch flag on metadata-only plan-slice calls
- **issue**: [Bug]: writeManifest performs a synchronous full-manifest disk write on the streaming tool-executor thread during a workflow tool call
- **issue**: [Bug]: gsd_plan_slice is structurally broken — it can only persist a slice plan as ONE monolithic tasks[] tool call, which fails 100% of the time on real slices; the contract must be redesigned for incremental persistence
- **gsd**: soften context warning session reroot
- **issue**: [Bug]: migrateToExternalState swallows a per-file copy failure then deletes the backup and reports success
- **issue**: [Bug]: GSD startup never calls `configureHttpDispatcher()`, so the `httpIdleTimeoutMs` setting is silently ignored and streamed LLM requests are pinned to undici's fixed 300s idle timeout
- **issue**: [Bug]: memories_fts stays empty when FTS5 becomes available after schema V19 already ran without it
- **issue**: [Bug]: saveEvidenceToDisk rewrites the entire evidence file 3 times per native tool call within an execute-task unit
- **issue**: [Bug]: destructive-command guard hard-blocks read-only commands that merely contain the text "rm … -rf" (grep / echo / commit message)
- **issue**: [Bug]: Root-write-leak guard flags `.gsd-backups/` and `.gsd-worktrees/` as leaks, hard-pausing `/gsd auto`
- **gsd**: route remaining headless siblings off the agent-modes barrel
- **issue**: [Windows][v1.3.0] /gsd auto exits back to PowerShell and headless auto child crashes during bootstrap with code 0xC0000409
- **issue**: Auto-mode silently ignores undeclared nested git repos: edits never committed, no warning
- **issue**: gsd_exec bash runtime spawns bare "bash" instead of using getShellConfig() — routes into WSL on Windows
- **issue**: [Bug]: Tool-call loop guard blocks legitimate distinct `read` calls in read-heavy turns — the 16th distinct file read in one turn is misclassified as a "repeated tool" / "infinite loop"
- **issue**: [Bug]: `/gsd pause` reports "paused" but never interrupts the in-flight agent turn (auto-mode keeps streaming tool calls until the model ends the turn)
- **issue**: [Bug]: Auto-mode execute-task prompt points the agent at a non-existent `tasks/T##-PLAN.md` in flat-phase projects (hand-built path ignores the layout-aware `relTaskFile` helper)
- **gsd**: require full untracked-set match before treating orphan stash as restored
- **issue**: [Bug]: Decision-deferred milestone slice is skipped by selection but counted incomplete at closeout, hard-stalling `/gsd auto`
- **gsd**: align plan-slice npm rule scope with the gate's actual parser
- **issue**: [Bug]: Startup orphan-stash audit re-applies a completed-milestone preflight stash onto the working tree without a clean-tree check
- **gsd**: anchor undo activity-log parsing on known unit types
- **issue**: [Bug]: Manifest restore truncates artifact projection files when full_content is empty
- **issue**: [Bug]: Attempt counter baked into hashed failure context defeats the duplicate-failure-context retry breaker
- **issue**: broaden plan-slice npm rule to cover require/import code examples
- **gsd**: parse non-milestone unit IDs in undo activity log regex
- **issue**: [Bug]: plan-slice prompt omits the npm package-existence rule its post-unit gate hard-blocks on
- **issue**: [Bug]: `/gsd undo` unchecks the PLAN.md box but leaves the DB task row closed, so the undo is silently reverted on the next render
- **issue**: [Bug]: A single throwing row aborts the entire decisions/knowledge to memories backfill, leaving a permanent tail desync
- **issue**: [Bug]: Verification-gate retry hashes volatile stderr, defeating the duplicate-failure breaker for host-check failures
- **issue**: [Bug]: metrics.json is rewritten with 2-space pretty-printing at unit closeout despite being read only by code
- run flat-phase backup pruning from auto worktrees
- **gsd**: treat .gsd-backups/ as runtime and stop safety false positives
- **gsd**: realign ADR-011/012 conformance tests and heal empty catch
- **deps**: sync pnpm-lock.yaml with web @gsd/agent-core workspace dependency
- align TUI transcript reducer with web turn-boundary and pre-tool streaming behavior
- **tui**: preserve tool args and finalize thinking on thinking_end
- **gsd**: remove leftover parsers-legacy import from auto-recovery.ts
- **gsd**: preserve full milestone prefix when capping queue context
- **worktree**: add logWarning to comment-only catch block in cleanupFailedSquashMergeState
- **types**: narrow DriftRecord/DriftHandler generics in #1034 stale-render blocker test
- **bug-3**: stale-render reconciliation loops on validation-blocked milestones made validation-blocked milestone summary drift return validation blockers instead of repair-loop failure.
- **bug-2**: Worktree merge failure teardown leaves orphan milestone branches cleaned failed milestone squash state and best-effort deleted milestone branches after conflict cleanup.
- **bug-1**: reactive-execute blocks legitimate lifecycle and diagnostic tools widened reactive-execute's scoped tool contract for status and diagnostic execution.
- **issue**: [Bug]: timeout/idle recovery advances a plan-slice unit when a stale PLAN.md merely exists, without verifying the DB has any tasks
- **retry**: preserve no-progress fingerprint across interleaved non-terminal retries
- **issue**: [Bug]: auto-retry re-streams the entire turn from scratch on a `terminated` stream error with no no-progress guard, turning one interrupted generation into 3 full re-streams
- **issue**: [Bug]: an in-flight tool card arms a 70ms full-render timer even when it renders as a static collapsed strip, driving ~14 full-tree TUI renders/sec for the whole duration of a long tool call
- **gsd**: tighten artifact and tool loop guards
- **issue**: [Bug]: milestone closeout false-blocks on \"missing UAT PASS verdict\" when the ASSESSMENT artifact is orphaned by a path migration (#1022)
- **auto-prompts**: remove duplicate resolveExpectedArtifactPath import
- **auto-prompts**: broaden research path resolution and fix telemetry skip reason
- **health-widget**: bypass project-state cache on widget re-init
- **gsd**: refresh project state cache on health widget re-init
- **issue**: [Bug]: the always-on gsd-health widget runs a synchronous recursive readdirSync project-state scan on every 60s refresh
- **quick**: invalidate pending-return miss cache when git branch changes
- **issue**: [Bug]: Cant do anything: Error: spawn ENAMETOOLONG
- **bug-4**: Planning phase can miss required research artifact execute-task prompts only advertise slice research when the artifact exists, preventing ENOENT reads for skipped S01 research.
- **bug-3**: DB connection can disappear after task transaction completes added regression coverage for DB loss across the summary write await boundary.
- **bug-2**: Stale-render repair fails instead of recovering DB-backed renders stale-render repair now binds to the project DB and retries after thrown or empty plan renders.
- **bug-1**: Task completion commits DB state when PLAN render fails task completion now reopens the captured DB before projection rollback so failed renders do not leave DB completion drift.
- **issue**: [Bug]: the always-on gsd-health widget's 60s "async" refresh runs synchronous PATH existsSync sweep + models.json JSON.parse on the main thread
- **issue**: [Bug]: in sessions that never used /gsd quick, each assistant turn_end re-spawns `git branch --show-current` because cleanupQuickBranch has no negative-result cache
- **issue**: [Bug]: the per-delta message_update hook does synchronous readFileSync of the write-gate snapshot when the assistant streams a consent question
- **issue**: [Bug]: Claude Code strict-phase prompt advertises ask_user_questions when the phase allowedTools omit it
- **issue**: [Bug]: interactive chat rebuilds all earlier text-run segments per render frame during a single streamed assistant turn, defeating the Markdown parse cache and hitching the TUI
- **issue**: [Bug]: The always-on health widget refresh ends with synchronous git-log spawns, freezing the TUI on slow repos
- **issue**: [Bug]: Claude Code strict-phase prompt advertises ask_user_questions when the phase allowedTools omit it
- **google-cli**: add non-null assertions for child.stdout and child.stderr
- **issue**: [Bug]: Cant do anything: Error: spawn ENAMETOOLONG
- **complete-task**: honest rollback error message and clear caches on projection failure
- **ci**: route openDatabase/getDbPath through db-workspace; update rollback test
- **issue**: gsd_task_complete: PLAN.md checkbox not toggled → stale-render reconciliation loop fails in pass 0
- **research-project**: steer context guidance to scout subagent orchestration, not gsd_summary_save/gsd_decision_save
- **health-widget-test**: double-cast factory through unknown to fix TS2349
- **health-widget-test**: capture factory in const to fix TS2349 narrowing after setInterval
- **gsd-exec**: clear timeout timer when abort signal fires
- **context-mode**: gate-evaluate nested guidance must not tell testers to dispatch subagents
- **issue**: [Bug]: An aborted gsd_exec keeps its child process alive until the timeout cap (up to 10 minutes)
- **issue**: [Bug]: The always-on health widget refresh ends with synchronous git-log spawns, freezing the TUI on slow repos
- **issue**: [Bug]: /gsd forensics re-queries every slice and task to compute six summary counts when three aggregate queries suffice
- **issue**: [Bug]: /gsd queue and /gsd rethink existing-milestones context inlines full active/pending CONTEXT, CONTEXT-DRAFT, and ROADMAP with no size cap
- **issue**: [Bug]: discuss-milestone CONTEXT-DRAFT resume seed is appended after the preamble cap, growing the prompt 1:1 with the draft
- **issue**: [Bug]: gate-evaluate prompt advertises the verification exec trio its narrow contract hard-blocks
- **issue**: [Bug]: milestone validate+complete closeout contracts omit the verification-lane exec trio their prompts advertise
- **issue**: [Bug]: complete-slice verification prompt advertises gsd_exec_search/gsd_resume that its own tool contract hard-blocks
- **issue**: [Bug]: guided discuss units advertise the interview-lane exec trio their contracts hard-block on live /gsd discuss turns
- **preflight**: restore cache with merge-state guard; align tests
- **issue**: [Bug]: research-milestone contract omits the research-lane exec trio its prompt advertises
- **issue**: [Bug]: /gsd worktree list/clean re-detects the main branch three times per worktree within a single command (#974)
- **issue**: [Bug]: replan-slice and reassess-roadmap inherit the planning-lane exec trio their narrow contracts hard-block (#973)
- **issue**: [Bug]: A single timed-out workflow MCP operation releases the serial mutation queue while it keeps running, so the retry races the zombie write
- **issue**: [Bug]: A cancelled secure_env_collect parks until the 10-minute elicitation timeout because the handler never passes the abort signal (#971)
- **issue**: [Bug]: gsd_summary_save content has no size cap → oversized single-argument save loses all work on stream abort (#966)
- **issue**: [Bug]: manual /gsd discuss terminal provider stream error returns before stopReason handling, so the failed turn is never surfaced (#957)
- **issue**: [Bug]: /gsd context token analysis serializes full tool-call arguments (including large content) with no redaction
- **preflight**: guard clean cache against mid-TTL merge-state changes
- **forensics**: mark commandsRun entry as failed for pending bash/bg_shell calls with no toolResult
- **issue**: refresh workflow DB before validation-block guard derives state
- **ci**: replace empty catch blocks in getContextSessionPart with logWarning calls
- **issue**: [Bug]: /gsd forensics reports "Errors: 0" for tool calls that started but never returned a result
- **prefs**: use indent+3 for first-array-item nested-object children in serializer
- align defer check with display text and enable auto-mode in #956 test
- **issue**: [Bug]: Per-commit `git rm --cached` cleanup loop re-runs on every unit dispatch (17 git spawns each time)
- **issue**: [Bug]: Preferences serializer writes `post_unit_hooks[].on_block` as literal `[object Object]`, breaking every reload of the gate config
- **issue**: [Bug]: Opening or scrolling the dashboard overlay runs the synchronous environment-doctor subprocess suite, freezing the TUI
- **agent-end-recovery**: do not defer to core retry when rawErrorMsg is empty
- **issue**: [Bug]: Milestone implementation-evidence check spawns one `git diff-tree` per commit across full history (N+1)
- **issue**: [Bug]: /api/visualizer forks a fresh Node subprocess on every poll with no caching (2/4/8 spawns/min)
- **issue**: [Bug]: Conflict preflight spawns 3–6 synchronous git processes on every `/gsd` command, even on clean repos
- **bug-2**: Consolidation scanner prepares LIKE query per row scanner source-marker detection now uses one memories-table pass with no per-row LIKE probe.
- **bug-1**: Maintenance work reruns before every user turn startup maintenance is now keyed by session instead of rerunning per turn.
- **issue**: [Bug]: `emitUokGate` reloads/parses preference files (plus a DB insert + audit write) on every `advance()` call, before the cheap disabled-flag check
- **issue**: [Bug]: Validation-block guard closes and reopens the SQLite DB from disk on every blockable command, even when nothing is blocked
- **issue**: [Bug]: Workspace store emits a new state object per streaming token, re-rendering every consumer (no emit coalescing)
- **complete-slice**: retry milestone roadmap render in post-hook when primary write failed
- **issue**: [Bug]: Unmerged-milestone command preflight SHA-256-hashes every dirty project file before checking whether any is relevant
- **complete-slice**: isolate projection try/catch blocks to prevent partial skips
- **issue**: [Bug]: gsd_complete_task re-renders every completed-task summary in the milestone within a single task completion, freezing the tool result
- **issue**: [Bug]: gsd_slice_complete re-renders every completed-task summary in the milestone within a single slice completion, freezing the tool result
- **issue**: [Bug]: empty errorMessage with a stream-failure signature in content classifies as `unknown` and pauses auto-mode instead of retrying
- **issue**: [Bug]: Auto-loop re-runs the full `advance()` pipeline with no backoff on a persistent "skip", pinning a core until the 500-iteration runaway cap (#939)
- **issue**: [Bug]: MCP config files re-read and re-parsed from disk 3–5× per Claude Code dispatch (#942)
- **issue**: [Bug]: Reorder Milestones does not effect /gsd (#875)
- **issue**: [Bug]: getWorktreeHealth re-detects the constant main branch per worktree (~4 spawns each), so health scans cost N×~9 git spawns (#940)
- **issue**: [Bug]: ChatPane rebuilds the entire conversation timeline array on every streaming token (#941)
- **issue**: [Bug]: Observability plan/complete boundary validators load artifact files sequentially in awaited loops (#929)
- **issue**: [Bug]: Post-execution cross-task signature check re-reads and re-parses every prior task's files on each task completion (O(N²)) (#926)
- **issue**: C:/Program Files/Git/gsd auto reports roadmap-divergence after DB-backed recovery even though milestone status and roadmap artifact are consistent (#930)
- **issue**: [Bug]: DB-authoritative state derivation re-scans milestone directories from disk on every derive (#937)
- **issue**: [Bug]: Working-tree status is read twice per commit (`git status --porcelain` then `git status --short`) (#938)
- **issue**: [Bug]: `gsd-browser --version` is spawned synchronously on every interactive startup, before the 24h update-cache check (#936)
- **issue**: [Bug]: metrics.json is fully read, de-duplicated, and rewritten on every unit completion (O(history)) (#935)
- **issue**: [Bug]: Dashboard overlay re-parses preferences markdown every 2s while open via uncached loadEffectiveGSDPreferences (#932)
- **issue**: Bootstrap migration leaves orphaned .gsd.migrating that never self-heals: recoverFailedMigration bails when junction exists, only /gsd doctor --fix recovers (#931)
- **issue**: [Bug] complete-slice unit stuck-loop: closer LLM hits HARD BLOCK on gsd_milestone_status (#934)
- **issue**: [Bug] DB migration to .gsd-backups/migrate-<ts>/ propagates only S##-PLAN.md (often a BLOCKER placeholder), orphaning S##-CONTEXT/RESEARCH/CONTINUE — strands the slice behind require_slice_discussion + repeated CONTEXT-DRAFT save failures (#933)
- **gitignore**: append granular GSD_RUNTIME_PATTERNS when .gsd/ is tracked (#927)
- **issue**: [Bug]: Workflow MCP repo-root discovery walks the directory tree ~4× per launch-config build and is uncached (#925)
- **issue**: [Bug]: GSD preferences are re-read and re-parsed from disk on every call, with no memoization (~6–8× per turn) (#924)
- **issue**: [Bug]: `git ls-files` is spawned synchronously on every `before_agent_start`, before the freshness TTL short-circuit (#923)
- **issue**: [Bug]: Parallel monitor overlay spawns sqlite3 synchronously and reads whole worker NDJSON logs on its 5s refresh, blocking the TUI event loop (#922)
- **issue**: [Bug]: Workflow MCP readiness preflight spawns a fresh stdio server child process on every 200 ms poll (#921)
- **issue**: [Bug]: Desktop notification delivery runs synchronous execFileSync (which + terminal-notifier/osascript) on the event loop (#920)
- **issue**: [Bug]: file-lock onLocked:"skip" callers burn ~250ms of Atomics.wait retries before skipping (#919)
- **issue**: [Bug]: Session-lock recovery uses a CPU busy-wait that pegs a core and blocks the event loop for up to 400ms (#918)
- **issue**: [Bug]: Worktree-log reconcile can freeze the entire Node event loop for up to 5s on sync-lock contention (#917)
- **issue**: [Bug]: Streaming chat message is fully re-parsed and shiki-highlighted over the whole growing buffer on every token (O(N²)) (#916)
- **issue**: [Bug]: notification-store `_withLock` busy-spins the event loop during lock contention (#915)
- **auto-artifact-paths**: layout-aware filename for ALL dir branches (#873)
- **issue**: [Bug]: nativeDetectMainBranch is uncached and re-invoked 5–6 times within a single worktree merge/diff operation (#914)
- **issue**: [Bug]: `initResources()` fast-path performs ~2,500+ synchronous recursive directory walks before the early return, even when the content hash matches (#913)
- **issue**: [Bug]: First-prompt `before_agent_start` runs a serial, un-gated chain of synchronous DB-open, backfills, projections, and scans (#909)
- **gsd**: flat-phase validation-path readers use layout-aware helpers (#876) (#878)
- **issue**: [Bug]: Planning/research unit prompts advertise GSD tools their contracts hard-block (#867)
- **auto**: scope stuck window to current session so stale entries don't block (#868)
- **auto-recovery**: fall back to project root when worktree lacks the artifact (#865)
- **auto-artifact-paths**: use META-only guard, not content-bearing guard
- **bootstrap**: assertCriticalGsdWorkflowToolsRegistered tolerates pre-bind
- **auto-artifact-paths**: resolveProjectMilestonePath ignores META-only dir
- **issue**: [Bug]: GSD TUI hangs/freezes, tool fails, when trying to execute gsd_plan_slice function during auto-mode
- **paths**: non-empty subdir counts as legacy content in dirIsContentBearingLegacyMilestone
- **paths**: ignore subdirs in dirIsContentBearingLegacyMilestone
- **bug-1**: Operational structured check ignores PASS verdicts Structured Operational matching now recognizes PASS and COVERED verdicts.
- **paths**: metadata-only milestones/<MID>/ must not flip layout to legacy
- **bootstrap**: registerToolSearchShim tolerates pre-bind runtime
- **renderer**: delete stale stub ROADMAP when skipping unplanned milestone
- **gsd**: remove stale stub ROADMAP when skipping unplanned milestone
- **gsd**: create phase dirs for unplanned milestones during flat-phase migration
- **auto**: typecheck errors and stable finalize-retry ledger strings
- **auto**: strip attempt counters from finalize-retry ledger summaries
- **auto**: stop finalize-retry loop masking the real verification failure
- **cc-cli**: distinguish ask_user_questions host timeout from cancel (#852)
- **model-router**: cross_provider:false must not be bypassed by non-Anthropic preferred session model in findModelForTier
- **model-router**: use bareModelId comparison for wasDowngraded to avoid false positives when preferred and configuredPrimary differ only in provider-prefix format
- **bug-2**: Light-tier fallback silently switches to Anthropic light-tier profile resolution stays on the selected/provider model instead of falling back to Claude.
- **bug-1**: Standard-tier routing ignores the selected session model standard-tier routing now prefers the selected session model over cheaper same-tier models.
- **ci**: restore pinned prompt phrases broken by PatchDeck compaction (activity-log + prompt-duplication-cuts tests)
- **ci**: update complete-slice Phase 2 gate baseline to accommodate issue #846 terminal-handoff rules
- **issue**: complete-milestone blocks with 'validation absent' when validate-milestone was skipped (worktree-merge cleanup)
- **issue**: depth-verification gate for milestone CONTEXT.md is permanent block: user confirmation does not unlock it
- **issue**: complete-slice LLM does project work after gsd_task_reopen, hits HARD BLOCK on gsd_plan_slice, then loops until context-window pressure
- skip git conflict reconciliation during doctor dry-run
- **issue**: Doctor unresolved_git_conflicts blocks auto-mode before attempting autoResolveSafeConflictPaths
- **issue**: [Bug]: KV Cache Completely Invalidated on Every User Turn
- **issue**: unmerged-milestone-guard uses diff instead of ancestor check: false-positive blocks every workflow command after a --no-ff merge
- **issue**: unregistered-milestone drift hints at /gsd recover --confirm but that is a destructive full reimport, not a targeted import
- **issue**: gsd worktree merge crashes: extension imports packages/pi-ai/src/ which doesn't ship in v1.3.0 tarball
- **issue**: doctor stale_crash_lock hint is wrong: 'Run /gsd doctor' doesn't clear; needs /gsd doctor fix
- **issue**: fix(run-uat): tool-unavailable retry delay too short for MCP startup race, causing stuck loop
- **issue**: [Bug]: auto mode is broken in 1.3.0
- **issue**: degrade to branch recovery when milestone branch is already checked out at root (#812-followup)
- **evidence-cross-ref**: narrow spawn signature to shell interpreters only
- **issue**: narrow infra spawn signature to missing shells only
- **issue**: Evidence cross-reference flags WSL bash-spawn failures as falsified verification, hard-pausing auto-mode on Windows
- **issue**: Stranded-milestone recovery silently checks out milestone branch in project root instead of recreating worktree
- **issue**: [Bug]: Switching to fallback models does not work correctly: switch but not start with new model
- **issue**: Bug: worktree-unregistered stuck loop - orphaned directories not cleaned up by safety validation
- **issue**: Auto-mode pause: PROJECT.md registers phantom bare-ID milestone colliding with planner's unique-ID milestone (unique_milestone_ids)
- **issue**: auto-pause: regenerable lockfiles (pnpm-lock, package-lock, etc.) are not auto-resolved, hard-pausing auto-mode
- **gsd**: open workflow db during state derivation
- **gsd**: open db before knowledge projection
- **mcp**: stop terminal server failures retrying forever + reap spinning orphans (#783)
- **compat**: exclude gsd.db from gsdTreeHasContent and always write .gsd/ on planning repair
- **compat**: skip writeGSDDirectory on capture when .gsd/ already exists
- **02**: revise plans based on checker feedback
- **compat**: use valid LogComponent in planning-compat warning
- **gsd**: import unseeded .planning/ via drift and respect sync dry-run
- **compat**: dry-run read-only and initial planning DB import
- **compat**: record .planning/ SHAs and fix doctor no-baseline signal
- **compat**: record planning projection shas and capture layout on first read
- **compat**: auto-activate .planning/ layout on first reconcile detect
- **compat**: add logWarning to empty catch in flushProjectionWritesToMarker
- **test**: update receivedDeps type to match Partial<ReconciliationDeps> signature
- **compat**: remove duplicate externalMarkdownEditHandler from registry
- **gsd**: run external-markdown-edit repair before DB re-render handlers
- **compat**: run external-markdown-edit repair before stale-render
- **gsd**: make sync dry-run read-only and clear quarantined compat marker
- **compat**: deep-copy EMPTY_MARKER to prevent shared-reference pollution
- **compat**: break module-init cycle in external-markdown-edit handler
- **db**: lazy-init Drizzle client to avoid import-time DATABASE_URL requirement
- **e2e**: force-skip 3 multi-milestone e2e tests via skipReason
- **e2e**: correct flat-phase artifact lookup for multi-milestone tests
- **e2e**: skip 3 multi-milestone e2e tests during flat-phase transition
- **auto-dispatch**: null-guard slicePlanPath before startsWith; re-enable stale detection test
- **stale-render**: gate detection on legacy layout; flat-phase returns empty
- **test**: re-skip recovery stale-render integration test
- **layout**: fully disable detectStaleRenders during flat-phase transition
- **gsd**: gate stale-render skips on resolved milestone layout
- **gsd**: skip flat-phase task summary stale detection
- **gsd**: re-enable flat-phase stale-render checks except plan checkboxes
- **e2e**: skip per-task summary assertions in remaining e2e tests
- **gsd**: defer flat-phase migration safely when DB unavailable
- **stale-render**: re-enable detection for legacy layouts; keep disabled for flat-phase
- **test**: skip recovery stale-render integration test during flat-phase transition
- **test**: update ensure-preconditions tests for flat-phase layout; use canonicalPhaseDirName
- **test**: ensure-preconditions test uses flat-phase paths
- **claude-code-cli**: use authoritative auto currentUnit for phase, not regex
- **layout**: use canonicalPhaseDirName in renderer; use resolveMilestonePath in importer
- **claude-code-cli**: stop ad-hoc turns being misclassified as workflow units
- **gsd**: resolve flat-phase task and verification-failure artifact paths in post-unit
- **test**: skip #442 stale-render parse-cache test during flat-phase transition
- **test**: declare base variable in skipped stale-render test for typecheck
- **layout**: skip stale-render tests during flat-phase transition
- **layout**: re-enable stale-render detection; clear path cache in checkAutoStartAfterDiscuss
- **workspace**: use layout-aware file resolution in checkAutoStartAfterDiscuss
- **layout**: disable stale-render detection + fix e2e assertions
- **workspace**: make scopeMilestone contextFile/roadmapFile/milestoneDir layout-aware
- **tests**: restore planFileName in stale-render detector; update register-hooks test to flat-phase
- **e2e**: stop bootstrap from creating legacy milestones/ dir on new projects
- **gsd**: relTaskFile returns correct path for flat-phase task summaries
- **layout**: stale-render SUMMARY/UAT detection uses buildSliceFileName
- **tests**: use flat-phase base in plan-slice DB tests; add @gsd/agent-core dist-redirect
- **gsd**: detect embedded tasks via <tasks> block, not only phases/ path
- **paths**: propagate milestone title to relSliceFile for flat-phase dir naming
- **test**: update regenerateIfMissing assertion to legacy slice plan path
- **gsd**: verify task completion from plan checkbox without summary file
- **layout**: revert worktree/auto-start path changes
- **test**: normalize completed_at timestamps in duplicate-slice comparison
- **content-validator**: match flat-phase **T01**: format in TASK_MARKER_RE
- **layout**: replace hardcoded 'milestones' path segments in production code
- **layout**: e2e assertArtifact checks flat-phase paths as fallback
- **layout**: use layout-aware paths in summary_save, validate, and complete
- **layout**: sync slice plan after plan-task in flat-phase layout
- **layout**: task-plan check applies when tasks/ exists; align checkbox assertions
- **layout**: make task summary paths layout-aware to avoid milestones/ side effects
- **gsd**: scan phases/ tree when milestones/ coexists
- **layout**: undo + dispatch tests green for flat-phase
- **layout**: undo test fixtures updated for flat-phase
- **layout**: dispatch tests updated for flat-phase task model
- 7 integration test failures for flat-phase layout
- **tests**: T11 plan path is T11-PLAN.md in phase dir, not slice plan
- **tests**: update workflow-tools.test.ts artifact paths for flat-phase layout
- **types**: add missing_roadmap to DoctorIssueCode union
- 3 remaining CI failures (roadmap path, slice regex, doctor missing_roadmap)
- address 4 remaining CI failures for flat-phase layout
- **types**: use valid LogComponent 'migration' in md-importer phases scan catch
- update tests and src for flat-phase planning layout
- replace empty catch with logWarning in md-importer phases scan
- **layout**: layout-aware paths for escalation, slice completion, guided-flow pseudo-milestones
- **import**: import shared phase dirs per milestone and merge legacy trees
- **layout**: complete-slice/task + eval-review + planning-crossval fixtures
- **layout**: update eval-review test fixtures for flat-phase
- **layout**: slice filename fallbacks and migration backup ordering
- **test**: remove stale taskPlanPath reference in plan-slice test
- **layout**: prompt filenames, slice artifact resolver, migration empty-DB, importer dedup
- **layout**: flat-phase ensurePreconditions and markdown scan
- **layout**: address bugbot review — exact phase prefix, suffixed IDs, slice import, fallback slug
- **layout**: update test fixtures for flat-phase paths and filenames
- **layout**: parse team-suffixed milestone IDs for phase number mapping
- **layout**: remove DB import from paths.ts; layout-aware path resolution and imports
- **dispatch**: skip task-plan recovery when tasks live in flat-phase slice plan
- **import**: flat-phase slice completion and legacy milestone artifact walk
- **layout**: backward-compat file naming + dual-write transition
- **layout**: path resolvers check old milestones/ dir as legacy fallback
- **import**: flat-phase checkbox is authoritative — skip per-task summary check
- **gsd**: restore milestones on migration rollback and flat-phase import checks
- **import**: apply completion-evidence check for flat-phase tasks
- **migration**: restore milestones/ on rollback; widen phase-dir regex
- **layout**: harden flat-phase migration and stale-render UAT repair
- **layout**: CI build error + migration verification + stale-render UAT path
- **gsd**: flat-phase layout discovery, migration, and parsing bugs
- **layout**: wire flat-phase migration at startup; add legacy fallback in findMilestoneIds
- **layout**: detectStaleRenders uses NN-MM naming for SUMMARY/UAT
- **gsd**: validate inline workflow MCP preflight config
- **layout**: all markdown-renderer tests green (28/28)
- **layout**: add files/verify to <tasks> block, update renderer test assertions
- **layout**: renderSliceSummary creates phase dir if missing
- **layout**: drift handlers + renderer tests for flat-phase
- **layout**: update drift tests + stale-render for flat-phase
- **layout**: parsePlan extracts tasks from <tasks> XML blocks
- **visualizer**: use workflow db opener
- **gsd**: continue fallback chain on rate limits
- **visualizer**: bound exported memories
- **visualizer**: load memories for exports
- **test**: assert no progress prompt for /gsd progress --do
- harden hermes cancel and progress fallback
- **mcp-server**: add CLI shebang
- harden Hermes cancel and cron project selection
- handle hermes command MCP failures
- respect Hermes GSD binding context
- harden hermes supervisor restart
- **hermes**: handle GSD fallback edge cases
- harden Hermes progress fallback
- harden Hermes bind and auto restart
- reset hermes supervisor session state
- correct Hermes supervisor notifications
- address hermes integration edge cases
- address hermes integration edge cases
- **hermes**: wire read CLI path, fixture .gsd, and contract tests

### Changed

- Pi/TUI and web state management Phase 1
- stop tracking .planning/ local workspace and research cache
- **ci**: refresh PR merge ref
- **test**: allow committed .gsd/ fixtures under tests/__fixtures__
- gitignore test-results artifacts
- trigger CI retry (web build import.meta intermittent)
- **deps**: bump undici from 6.24.1 to 8.5.0

## [1.3.0] - 2026-06-21

### Added

- **update**: reconcile stale PATH gsd-browser binary after install
- **gsd**: route UAT sign-off and worktree-degradation blockers through the guidance catalog
- **gsd**: fix shell-tool selection — uncapped sync bash, interruptible await, graceful kills
- **browser-tools**: proven engine resolution — gsd-browser primary for web apps (ADR-037)
- **gsd**: add the Unit Closeout module with the Interactive Closeout adapter (ADR-032)
- **gsd**: Tool Surface Readiness gate — verify live tool surface at SDK init before the first model turn
- **claude-code-cli**: expose Claude Fable 5 as an Opus-tier model
- **pi-ai**: add Claude Fable 5 with Opus-tier thinking
- **gsd**: gate all-complete auto exit on milestone settlement
- **update**: warn on stale claude code runtime
- **web**: allow disabling web token auth

### Fixed

- **browser-tools**: fall back to PATH when bundled gsd-browser lacks native bin
- **test**: restore verify:full unit test parity after prompt and dist-test drift
- **gsd**: keep implicit token profile from skipping research
- **test**: update provider order in web-onboarding-contract.test.ts
- **test**: add clearBlockingError stub to createHost() in input-controller.test.ts
- **test**: bump execute-task prompt baseline to 13770 (actual ~8259 chars)
- escape Windows path in test-theme-colors regex assertion
- **test**: don't add stale_crash_lock to issues when it has been fixed
- **test**: fix remaining fed0172a test failures across 9 files
- start activity pulse on agent_start when default loader is suppressed
- **tui**: stop activity loader before clearing status container on agent_start
- allowlist harness.test.ts and utilities.test.ts in pi boundary check
- **test**: update mocks for fed0172a registry/profile-default changes
- **footer**: abbreviate Windows home paths with backslash separators
- **test**: use short oauth fixture to pass secret scan in CI
- **test**: avoid ya29-shaped token in provider migration test
- **gsd**: anchor token profiles, harden worktree dispatch, and expand logging
- **agent-core**: forward resolved model in before_provider_request event
- **gsd**: gate provider-keyed web search tools on configured credentials
- **pi-agent-core**: terminate tool batch on external results to stop duplicate assistant bubbles
- update package tests broken by Variant A transcript migration
- **mcp-server**: do not resolve POSIX absolute paths on Windows in resolveComparableProjectPath
- remove duplicate assertLinesFit declaration in tui-header-lifecycle test
- export GsdProgressState and GsdProgressWidgetMode from @gsd/pi-coding-agent
- restore autoCompact footer hint and implement small widgetMode layout
- **pi-tui**: graceful shutdown when stdout pipe dies with EIO
- build error, session-switch strip, manual collapse, tool collapse, OSC zone
- **tui**: preserve progress strip timers, collapse toggles, and OSC zones
- **gsd**: clear progress strip on completion and session switch
- prevent dispose recursion in setGsdProgress and clear strip at completion
- **gsd**: route queue order writes through transaction runner (#778)
- **gsd**: fail closed on incomplete migration backups (#779)
- **gsd**: anchor cwd before auto resume (#776)
- **mcp-server**: avoid cwd lookup for project-qualified MCP orphans (#774)
- **mcp-server**: gate workflow readiness and MCP server lifecycle (#760)
- **gsd**: surface actionable SQLite db-open warnings (#756)
- **gsd**: harden auto-loop worktree safety, dispatch history, and modularize phases (#755)
- **issue**: models.json custom headers not applied to outgoing requests
- **gsd**: reject disabled hard-blocker escalation
- **tui**: fix inline image rendering in tool cards (overflow, stacking, alignment)
- **gsd**: ignore completed workflow template state
- **update**: refresh bundled gsd-browser
- **auto-start**: scope strandedRecoveryAction to locked milestone
- **issue**: [Bug]: Deadlock when trying to resume a parallel workflow
- **issue**: Bug: gsd_decision_save sets active slice to 'deferred' when decision text mentions the slice ID + contains 'defer'
- **resource-loader**: keep hasStale and sync in agreement to avoid endless resyncs
- **resource-loader**: detect missing gsd-browser support files and preserve skill on resolve failure
- stop installing placeholder gsd-browser skill support files
- source gsd-browser skill from package
- **issue**: ENOENT: process.cwd() crash in teardownAutoWorktree when cwd was deleted during milestone merge
- deepen workflow event ledger
- revert orchestrator/runFinalize closeout-skip guard
- **gsd**: clear toolUnavailableRetries on verification success
- apply milestone closeout idempotency guard on production auto paths
- defer transport check to runUnitPhase and preserve closeout idempotency on git errors
- restore transportGate + add regression tests for transport gate and double-complete guard
- allow terminal closeout recovery when milestone DB is closed but merge is pending
- apply terminal closeout idempotency guard on canonical complete path
- refresh workflow DB before milestone closed-status guard
- **prompts**: suppress repeated completion banner across orchestrator re-entries
- centralized transport gate + milestone double-complete guard
- **auto**: preserve tool-unavailable retry counter across unit re-dispatches
- MCP tool-availability race — faster startup + bounded retry
- **auto**: force-stop remote auto-mode sessions
- **gsd**: hand off completed web tasks to browser UAT
- **gsd**: relax looksLikeTable to allow prose preamble and missing separators
- **issue**: roadmap-divergence reconciliation drift persists after repair: parseTableSlices false-positive on demo text containing | characters
- **gsd**: follow milestone lease creation contract
- **update**: make gsd-browser path reconcile fail-soft
- **bug-2**: Primary model is not retried after limit reset rate-limited primary models are temporarily skipped until their reset window expires, then retried.
- **bug-1**: Fallback model is selected but not used immediately runtime fallback now updates the active unit model before immediately continuing.
- **mcp**: coerce legacy verificationEvidence strings and numeric attempt
- **mcp**: import sanitizeSchemaForMoonshot into local scope
- **mcp**: sanitize tool schemas for Moonshot/Kimi APIs
- **auto**: skip stale verification retry when no milestone is active
- **issue**: Orchestrator bails on dispatch when all milestones parked — pre-planning rules never fire
- **gsd**: keep milestone-closeout off the parsers-legacy decision path (ADR-017)
- **gsd**: address bugbot review findings on idle residue detection
- use written summary path in repair and unify terminal detection
- **gsd**: treat stale SUMMARY repair as failure and honor closed status aliases
- **gsd**: surface idle milestone residue recovery on /gsd home
- **gsd**: use shared terminal milestone check in doctor git cleanup
- **gsd**: broaden milestone terminal detection and repair missing SUMMARY
- **gsd**: treat a corrupt write-gate snapshot as a full reset
- **issue**: [Bug]: GSD runs in a loop doing it's job until all tokens are gone.
- **issue**: [Bug]: GitHub Copilot login doss not work in v1.1.1
- **update-check**: require npm.cmd sibling for Windows --prefix pinning
- **gsd**: only delete milestone placeholder this call inserted
- **issue**: [Bug]: gsd-pi upgrade does not work after v1.0.2
- **gsd**: prevent orphan milestones and refresh plan-milestone leases
- **gsd**: ensure milestone exists and block active lease before one-shot plan
- **issue**: [Bug]: Cant do anything: Error: spawn ENAMETOOLONG
- **issue**: One-shot mutating commands (`new-milestone` / `gsd_ln`) bypass the Phase B lease layer — unsafe to co-run with an active `gsd auto` worker
- **ci**: pin install-action to existing cargo-audit tag commit
- **dependabot**: use root npm entry only for pnpm monorepo
- **gsd**: mirror runtime-harness UAT promotion in checkNeedsRunUat dispatch gate
- **gsd**: promote browser-executable UAT to runtime harness when self-contained
- **gsd**: parse bare UAT Type declarations instead of defaulting to artifact-driven
- **gsd**: parse bare UAT Type declarations instead of defaulting to artifact-driven
- **gsd**: keep active requirements fallback compact for slice-scoped full calls
- **gsd**: avoid full requirements fallback on empty db query
- **gsd**: tolerate legacy retry-store sessions
- **auth**: keep blocked oauth providers in api-key login
- **ci**: restore pnpm-lock.yaml overrides section dropped during lockfile refresh
- **issue**: Verification retry budget resets on every /gsd auto restart — verificationRetryCount and exhaustedVerificationUnits not persisted, causing unbounded redispatch
- **auth**: fall back to stored API key when OAuth refresh fails
- **auth**: prefer OAuth subscription routes over platform API keys
- **gsd**: honor PREFERENCES.md models over session default in /gsd auto
- **web**: restore ! prefix for raw shell commands in browser input
- **gsd**: gate browser daemon warm-up on active engine and surface forbidden tools
- **ci**: stabilize browser daemon tests and prompt golden gate
- **test**: use t.skip for conditional browser daemon prep tests
- **gsd**: pre-warm gsd-browser daemon before browser UAT dispatch
- **gsd**: prepend Tool Surface guidance to auto-mode unit prompts
- **gsd**: make destructive-command HARD BLOCK escapable via confirmation
- **lockfile**: align web postcss specifier with workspace override to fix pnpm 10 frozen install
- **lockfile**: restore overrides section dropped in prior lockfile regeneration
- **issue**: [Bug]: TUI streaming renderer duplicates the prose line before a code fence (mid-buffer reflow misclassified as tail append; scrollback-clamp re-emits boundary line)
- **issue**: [Bug]: Error: 400 {"error":{"message":"The use of the web search tool is not supported.","code":"unsupported_value"}}
- **skills**: prefer project-local skill path over user-global in create-skill workflows
- **bug-1**: Package @opengsd/gsd-pi not published to npm registry added ETARGET/notarget troubleshooting section with wait-and-retry, npx, and build-from-source options to docs/user-docs/troubleshooting.md.
- **issue**: update stale ~/.claude/skills path in executable-code.md reference example
- **issue**: [Bug]: Skill docs and workflows reference the wrong project-local skill directory
- **browser-tools**: satisfy contract tools browser_click/type/verify/reload via gsd-browser translations
- **gsd**: fail loud on missing workflow tools
- **gsd**: address reviewer feedback on artifact reference check
- **gsd**: block planning-artifact references in task IO fields
- **gsd**: stop run-uat context-mode guidance steering to forbidden gsd_exec
- **gsd**: external-engine post-hoc gate replay must not clobber verified depth gates
- **overlay**: remove runtime fallback to ~/.pi/ directories
- **gsd**: correct terminal MCP status set to match SDK literals
- **gsd**: tool surface readiness must pass pending MCP servers through, not abort
- add package.json to src/resources/shared so Node.js treats compiled files as ESM
- **gsd**: closeout hook resolves basePath from tool input, not ctx.cwd
- revert accidental pnpm-lock.yaml churn — restore overrides matching package.json
- **gsd**: block readiness gate when workflow server is absent from init surface
- **mcp-server**: warm workflow bridges at stdio startup, fail spawn on broken bridge
- **gsd**: classify 'No such tool available' as transient tool-unavailable, retry instead of pausing
- **issue**: checkoutBranchWithStashGuard: untracked-restore collision resolver scoped to .gsd/ only — non-.gsd/ files (e.g. .claude/settings.local.json) still throw isolationDegraded (incomplete fix for #134)
- **issue**: Idempotent re-advance cancels the in-flight unit and hard-stops auto-mode (category:unknown)
- **gsd**: restore project-root walk for tab completion from subdirectories
- **gsd**: remove stale canonical dir when legacy worktree is cleaned in createWorktree
- **gsd**: stale canonical dir must not shadow live legacy worktree in worktreePathFor
- **gsd**: honor stranded branch recovery on milestone re-entry instead of recreating the worktree
- **gsd**: eliminate safety-harness false positives for external engines and degraded isolation
- **skills**: quote gsd-browser SKILL.md description to fix YAML parse error
- **gsd**: clear pending auto-start when a fresh conversation replaces the interview
- **gsd**: exclude discussion-scratch milestone dirs from startup drift check
- **test**: add MCP-scoped gsd_plan_slice regression test and fix lockfile mismatch
- **test**: restore discuss-slice tool-gating contract broken by #627 fix
- **lockfile**: restore postcss specifier to match root override
- **issue**: [Bug]: GSD Auto not working because toolset is not exposed?
- **gsd**: drop constructor parameter properties from IllegalPhaseTransitionError
- **gsd-db**: thread dbPath into migrateSchema; use RunResult.changes for tasksReset
- **gsd**: add logWarning statement to empty catch in isAgentTurnInFlight
- **gsd**: don't reap live discuss sessions as stale pending auto-start
- **gsd**: hydrate write-gate state from disk so MCP-child gate verifications survive agent_end
- **gsd-db**: atomic resetSliceCascade — close non-atomic undo reset (candidate 1)
- **gsd-db**: atomic resetSliceCascade — close non-atomic undo reset (candidate 1)
- **release**: build core before prod typecheck:extensions parity gate
- **gsd**: re-project markdown after milestone transitions and startup drift
- **web-app-uat**: exclude playwright install scripts from test-script detection
- **gsd**: remove dead always-truthy guards from validation path reads
- **web-app-uat**: tighten playwright script detection and dependency fallback
- **tui**: realign viewport after phase-complete pinned output teardown
- **gsd**: honor manual validation verdict overrides in auto-mode
- **workflow-tools**: make verification field optional in sliceCompleteSchema
- **user-input-boundary**: handle serverToolUse blocks in messageHasPendingAskUserQuestionsTool
- **user-input-boundary**: use externalResult to detect completed ask_user_questions tool calls
- **user-input-boundary**: treat externalResult as completion signal in messageHasPendingAskUserQuestionsTool
- **claude-code-cli**: render MCP elicitation answers and skip duplicate approval pause
- **claude-code-cli**: keep in-flight ask_user_questions elicitation alive through the foreground approval pause
- **claude-code-cli**: render MCP elicitation answers and skip duplicate approval pause
- **claude-code-cli**: resolve self-cancel loop for ask_user_questions elicitation
- **claude-code-cli**: keep in-flight ask_user_questions elicitation alive through the foreground approval pause
- **register-hooks**: alias fallback must not resurface when canonical is already present
- **issue**: execute-task: gsd_task_complete missing from tool surface when MCP registers alias gsd_complete_task (adjust_tool_set strips alias before resolveScopedToolNames)
- **tui**: scope isSubTurnTextReplacement orphan to replaced segment only
- **tui**: tighten isHandoffWaitRestatement to prevent over-suppression
- **claude-code-cli**: keep in-flight ask_user_questions elicitation alive through the foreground approval pause
- **claude-code-cli**: await dialog fallback so in-flight guard is held during the wait
- **claude-code-cli**: stop auto-mode watchdogs from self-cancelling ask_user_questions
- **issue**: [Bug]: Stuck in git conflict state
- **ci**: restore pnpm-lock.yaml overrides block dropped by drift
- **issue**: [Bug]: Unable to run forensics when there is a git conflict
- **issue**: Discuss flow emits two next-step blocks: global system.md convention collides with discuss.md "Next steps:" handoff
- **issue**: Bug: createWorktree throws stale-state error for orphaned worktree directories not registered with git
- **gsd**: stop duplicate claude code question fallback
- **gsd**: use unitId: project for all invalid_preferences doctor issues
- **gsd**: restore browser UAT tool availability
- **gsd**: treat malformed global preferences symmetrically with malformed project
- **pi-tui**: handle Kitty keyboard release events
- **gsd**: surface preference diagnostics
- restore pnpm-lock.yaml overrides block dropped in fix commit
- **gsd**: suppress external cli structured questions
- **issue**: 'Stream ended without finish_reason' misclassified as unknown → auto-mode pauses indefinitely (OpenAI-completions provider mid-stream cut)
- **issue**: [Bug]: CODEBASE.md TTL blocks fingerprint check — timestamp stale for 30s after file changes
- **bug-2**: Orchestrator stuck-window reset on pause/resume (`auto/orchestrator.js:889, 909`) removed `dispatchKeyWindow` reset from `resume()` and guarded the reset in `stop()` to only fire on hard stops (not on `"pause"` reason)
- **bug-1**: Over-broad transient classification in `auto/run-unit.js:98` added `isStructural` check in session-error catch; `TypeError`/`is not a function` errors now set `isTransient: false` instead of always `true`
- **issue**: strip bracket-wrapped depends in renderer and importer (#566)
- **issue**: widen SLICE_ID_RE and add reassess cross-milestone depends validation (#566)
- **roadmap-slices**: preserve range tokens through depends filter before expandDependencies
- **issue**: add md-importer and gsd-db defense-in-depth for #566 bracket-wrapped depends
- **issue**: Bug: gsd_plan_milestone accepts depends values like ["[S01]"] — corrupts DB and produces unrecoverable 'No slice eligible' block
- **gsd**: restore workflow MCP transport gate for scoped runtime tools
- **issue**: bug: /gsd verdict pass leaves WAL un-checkpointed; next /gsd auto re-shows blocked
- **ci**: repair Discord release changelog announcements (#560)
- **ci**: revert pnpm/action-setup to v4 (v6 drops node-gyp, breaks native builds)
- **ci**: update npm-publish test to match upload-artifact@v7 bump
- **ci**: drop pnpm cache from build-native publish job
- **issue**: [Bug]: merge_strategy: merge is not respected
- **publish**: restore npm overrides to package.json for published consumers
- **ci**: key concurrency group on PR number, not branch name
- **ci**: commit live-workflow harness + fix cleanup TARGET_VERSION pipe
- **ci**: extend heavy-code gate to all .github/ paths
- **ci**: address three new Bugbot findings on c1a1d564
- **lockfile**: regenerate to include restored overrides from cf8fe573
- **ci**: restore dropped overrides + classify workflow changes as heavy-code
- **publish**: verify dist-tag after workspace package skip or race
- **test**: accept dist/ parent as coverage for dist/web in files assertion
- **ci**: let timestamp parse failures abort cleanup-dev-versions job
- **publish**: verify prerelease dist-tag after race; derive workspace auth guard from package manifest
- **publish**: guard empty workspace-package list in CLI and shell consumer
- **security**: override transitive uuid + postcss to patched versions
- **release**: publish all required packages to npm and verify before cutting the GitHub release
- **ci**: harden CI and supply-chain from multi-agent review
- **release**: make workspace package publish resilient to npm propagation
- **release**: install optional deps before web build in native publish
- **release**: publish @opengsd workspace packages from their dirs
- update release lockfile
- **release**: restore native engine packages in lockfile and prevent recurrence
- **agent-modes**: detach spawned URL opener to avoid holding event loop
- **tui**: preserve completed tool card status

### Changed

- **deps**: bump undici from 7.26.0 to 7.28.0
- faster text measurement, leaner startup, snappier interactive open + render (#762)
- ignore local .opencode/ agent state
- **gsd**: deepen workflow architecture seams
- **gsd**: single consent verdict engine; delete user-input-boundary shim; streaming pre-filter
- **gsd**: drop write-only epoch, collapse double snapshot reads, route host gate writes through the host adapter
- **deps-dev**: bump esbuild from 0.25.12 to 0.28.1
- **gsd**: canonical closed-status in assessment backfill; getClosedSliceIds helper; slice summary carries title
- **gsd**: single dispatch-key grammar, leaner ledger lookups, drop dead suppression entry point
- **gsd**: declare the engine hook contract; consolidate tool-name normalizer seam
- **gsd**: name the write-gate two-process seam — host/child adapters, epoch-stamped snapshot, per-basePath deferred gates
- **gsd**: deepen consent questions behind one module with per-kind fail policy (#528, #682)
- **gsd**: route dispatch decisions through DB queries, ban parsers-legacy from decision paths (ADR-017)
- **gsd**: deepen dispatch history behind one module; rehydrate stuck window across sessions (#482)
- **pi-ai**: decouple model generation from build
- **tests**: deepen integration e2e fixtures
- **browser-tools**: commit verified engine outcome back into the resolution record (simplify-review)
- **gsd**: compose web-app UAT guidance from the resolved browser engine
- **browser-tools**: key the managed adapter's surface to the contract; verify server coverage at warm-up
- **gsd**: pair browser MCP server recognition with its launch-config owner
- **gsd**: make the Browser Automation Contract a real module
- **gsd**: apply simplify-review findings to notice modules
- **gsd**: deepen user-facing notice & guidance modules
- trigger CI
- **gsd**: extract the Publication module from mergeMilestoneToMain (ADR-034)
- **gsd**: introduce the Unit Registry as the single declaration point for unit types (ADR-033)
- **gsd**: simplify-pass cleanups on the tool-surface readiness seam
- **gsd**: single tool-naming seam — typed unit tool lists, one MCP name parser
- **gsd**: apply simplify-pass cleanups to worktree placement seam
- **gsd**: extract git checkout/stash recovery from auto-worktree into worktree-git-recovery
- **gsd**: introduce worktree-placement seam with canonical .gsd-worktrees/ location
- **gsd**: collapse worktree path-identity detection into worktree-root seam
- **gsd**: two-altitude state machine — phase invariant, status core, typed vocabulary (ADR-030)
- **gsd-db**: fold complete-slice cascade into db/writers/cascades.ts (candidate 1)
- **gsd-db**: fold skip-slice cascade into db/writers/cascades.ts (candidate 1)
- **gsd-db**: fold reopen cascades into db/writers/cascades.ts (candidate 1)
- **gsd-db**: lift reads into db/queries.ts — the read seam (candidate 3)
- **gsd-db**: peel manifest restore + legacy import into db/writers/import-restore.ts
- **gsd-db**: peel worktree reconciliation into db/writers/reconcile.ts
- **gsd-db**: peel memory writers into db/writers/memory.ts
- **gsd-db**: extract db/engine.ts — connection + lifecycle + schema keystone
- **gsd**: two-altitude state machine — phase invariant, status core, typed vocabulary (ADR-030)
- **gsd-db**: fold complete-slice cascade into db/writers/cascades.ts (candidate 1)
- **gsd-db**: fold skip-slice cascade into db/writers/cascades.ts (candidate 1)
- **gsd-db**: fold reopen cascades into db/writers/cascades.ts (candidate 1)
- **gsd-db**: lift reads into db/queries.ts — the read seam (candidate 3)
- **gsd-db**: peel manifest restore + legacy import into db/writers/import-restore.ts
- **gsd-db**: peel worktree reconciliation into db/writers/reconcile.ts
- **gsd-db**: peel memory writers into db/writers/memory.ts
- **gsd-db**: extract db/engine.ts — connection + lifecycle + schema keystone
- **gsd**: modularize git closeout workflow
- **gsd**: extract discussion handoff boundaries
- **gsd**: deepen claude code question flow
- **gsd**: deepen orchestration architecture
- **issue**: rename cleanupSquashConflictState and update stale comments (#549)
- **package**: add publish access:public, drop dead overrides + TUI prototypes

### Fixed

- **tui**: exit gracefully when stdout closes during interactive shutdown instead of crashing on terminal write errors
- **gsd**: stop external engines from getting permanently stuck on "Discussion already in progress" — on claude-code-cli the host ingests the model turn's tool blocks after the workflow subprocess already verified the discuss depth gate, so re-arming the gate post-hoc wiped that verification and silently blocked the discuss→auto handoff; the re-arm is now skipped for an already-verified gate, relayed MCP gate answers are read from `result.structuredContent`, and a milestone left stuck by an earlier clobber self-recovers on the next `/gsd`
- **gsd**: durably commit interactive milestone completions — completing a milestone outside auto-mode now commits the working tree where the work sits instead of silently bypassing `git.isolation`; under configured worktree/branch isolation a milestone closed outside its milestone worktree/branch surfaces a Needs Attention notice rather than finishing with untracked source files and no merge
- **gsd**: honor an adopted stranded-milestone branch when auto mode re-enters the milestone — resuming saved milestone work no longer fails worktree creation with "already in use by another worktree" and stops emitting a degraded-isolation warning on every re-entry; configured worktree isolation is restored for the next milestone once the recovered one merges
- **skills**: quote the gsd-browser SKILL.md description so the skill loads in Claude Code — an unquoted colon in the description was parsed as a nested YAML mapping and rejected the frontmatter
- **gsd**: make undo's slice reset atomic — an interrupted reset can no longer leave a slice partially reset (tasks reset but slice status not, or vice versa)
- **claude-code-cli**: keep in-flight ask_user_questions elicitation alive through the foreground approval pause
- **claude-code-cli**: stop auto-mode watchdogs from self-cancelling ask_user_questions
- **gsd**: stop duplicate claude code question fallback
- **issue**: [Bug]: After upgrading to version 1.1.1 GSD is stuck for missing toolset

## [1.2.0] - 2026-06-06

### Added

- **tui**: add running tool rail sweep
- **gsd**: per-phase thinking level configuration (#497, #508)
- **gsd**: add planner handoff after planning
- **update**: add gsd-browser release notices
- **browser-tools**: use managed gsd-browser engine
- **gsd**: add post-unit hook criticality gates
- **gsd**: compact small auto widget
- **tui**: instrument first-visible response latency
- **pi-ai**: add MiniMax M3 direct model
- **pi-ai**: generate anthropic vertex models
- **web**: set wordmark logo to "GSD-Pi Web"
- **pi-tui**: add mouse support (clicks + wheel) to the TUI
- **gsd**: add opt-in local notification bell

### Fixed

- **issue**: [Bug]: Auto-mode re-dispatch loop: zero-tool rate-limit guard is blind to reasoning/thinking blocks
- **issue**: auto-mode subprocess cannot call memory_query or capture_thought — tool name mismatch between pi-native and MCP-workflow surfaces
- **gsd**: keep milestone closeout surface durable
- **gsd**: port graduated stuck-recovery into the orchestrator (#442)
- **test**: update prepareForUnit test to track refactored location in orchestrator.ts
- **pi-coding-agent**: ignore empty stored api keys
- **claude-code-cli**: load user Claude settings
- **gsd**: stop malformed milestone lines from swallowing the next one
- **gsd**: self-heal milestone sequence projection
- **gsd**: soften section gate tool redirects
- **gsd**: avoid false worktree planning pauses
- **browser-tools**: scope artifacts to tool cwd
- **tui**: hide thinking transcript cards
- **gsd**: constrain source observation context
- **gsd**: refresh source observations after file mutations
- **gsd**: preserve active unit source context
- **gsd**: harden slice planning output contract
- **gsd**: prevent stale queued draft from blocking real active milestone
- **gsd**: persist new milestone question drafts
- **gsd**: honor inline thinking on a model-less models entry
- **gsd**: floor + capability-clamp thinking on hook model override
- **gsd**: add appliedThinkingLevel to loop-deps selectAndApplyModel return type
- **gsd**: preserve per-phase thinking through hook model override
- **gsd**: find unit-specific thinking block when model falls through to sibling
- **gsd**: don't let a model-less phase entry shadow sibling fallback
- **subagent**: add thinking to TaskParam so dispatch typechecks
- **gsd**: treat milestone-complete finalize break as successful completion
- **gsd**: clamp explicit no-model thinking instead of raw setThinkingLevel
- **gsd**: address Bugbot review on per-phase thinking
- **gsd**: clear stale gsd-step and gsd-progress on complete-milestone stop
- **gsd**: repair descriptor stale-render plan output
- **gsd**: stop auto timer after milestone closeout
- **gsd**: canonicalize milestone id in stale-render plan/summary repairs
- **gsd**: track DB recovery evidence surfaces
- **gsd**: require explicit data-loss ack in interactive recover
- **gsd**: canonicalize milestone ids in markdown hierarchy scan
- **gsd**: address Cursor Bugbot review on recover safety
- **gsd**: harden drift reconciliation single-writer + projection invariant
- **gsd**: project prior-milestone summaries into worktrees
- **gsd**: align quality gate evaluation contracts
- **gsd**: remove planner command surface
- **gsd**: align phase tool contracts with prompts
- **gsd**: restore gsd-browser skill trigger
- **browser-tools**: default browser automation to playwright
- **gsd**: guard bare /gsd reentry call with non-fatal try/catch
- **gsd**: re-enter active worktree on cold start instead of searching
- **gsd**: surface manual UAT validation path for human checks
- **browser-tools**: repair gsd-browser launch and auto-init for web apps
- **gsd**: scope web-UAT gate to artifact-driven only
- **gsd**: use canonical hasBrowserRequiredText for the web-UAT gate
- **gsd**: launch gsd-browser for live/mixed UAT and gate web UAT classification
- **issue**: [Bug]: Failed to run provider setup
- **auto**: run-latency quick wins (stalled-tool timeout, resume thrash, skill bloat, switch noise)
- apply tool result truncation in all modes, not just auto-mode
- **bug-7**: getToolBaselineSnapshot returns stale baseline after MCP connects mid-session
- **bug-6**: guided-flow transport preflight uses parent activeTools, breaking test
- **bug-5**: preflight uses narrowed activeTools snapshot before baseline restore
- pass activeTools/sessionAuthMode/sessionBaseUrl to resolveDispatch in decideNextUnit; restore lockfileVersion 9.0
- **issue**: Auto-mode dispatches run-uat into tool-starved session; transport preflight never verifies MCP tools are connected — remaining changes
- **bug-4**: register-hooks.ts buildRunUatGsdToolSet silently returns reduced surface on resolution failure `buildRunUatGsdToolSet` in `register-hooks.ts` now logs a warning when any required run-uat workflow tool is absent from the resolved surface.
- **bug-3**: tool-contract.ts closeout regex omits 'uat', misclassifying gsd_uat_result_save added `uat` to the closeout regex in `tool-contract.ts` so `gsd_uat_result_save` is properly recognized as run-uat's closeout tool.
- **bug-2**: auto-dispatch.ts run-uat rule never calls transport preflight before dispatch added `activeTools`/`sessionBaseUrl`/`sessionAuthMode` to `DispatchContext`, imported transport preflight in `auto-dispatch.ts`, and call it in the run-uat rule before incrementing the retry counter; pass the new fields from `auto/phases.ts`.
- **bug-1**: getWorkflowTransportSupportError skips MCP tool verification when activeTools is known fixed `getWorkflowTransportSupportError` to check all required tools against `activeTools` when known, not just the non-MCP subset; updated 2 tests that asserted the buggy behavior.
- **gsd**: control responses payload context
- **issue**: Auto-mode re-dispatches zero-tool-call units with no cap, wasting ~4 billed prompts per stuck unit (phases.js:2055)
- **issue**: Guided flow under claude-code falsely aborts: workflow-MCP surface tools re-validated against pi.getActiveTools()
- **gsd**: present browser tools for executable UAT
- **gsd**: reject unrecognized uatType values in executeUatResultSave
- **gsd**: validate submitted presentation before canonical merge
- **gsd**: always merge canonical presentation regardless of plan ID
- **gsd**: harden run-uat tool contract
- **gsd**: block split-brain milestone closeout
- **gsd**: prevent double notification on 4th+ DB row recovery call
- **gsd**: accept context-only discuss handoff
- **gsd**: hide model-facing gate prompts in tool UI
- **gsd**: preserve closeout UI during session reroot
- **complete-slice**: backfill verification from prior summary when omitted
- **issue**: Auto-mode loops to per-unit cost cap on MCP -32602 tool-validation errors (not classified as deterministic)
- **update**: use effective browser version for checks
- **mcp-server**: avoid remote question fetch handle leaks
- **gsd**: block failed post-unit hook completion
- **rtk**: surface validation diagnostics
- **gsd**: resolve UAT runtime rebase conflicts
- **gsd**: move artifact-driven check before nonAutomatable escape hatch
- **gsd**: check runtime UAT evidence per-slice to prevent cross-slice bypass
- **gsd**: accept runtime UAT evidence in browser gate
- **gsd**: harden workflow tool contracts
- **agent-core**: align threshold compaction with context estimate
- **gsd**: also check heading titles for browser requirements
- **gsd**: track heading depth in hasBrowserRequiredText to prevent section context loss
- **gsd**: align run-uat result save prompt
- **gsd**: repair UAT doctor recovery
- **gsd**: guide absence checks away from grep counts
- **gsd**: prevent serialized subagent task arrays
- **gsd**: pause after discuss dispatches
- **gsd**: pause unresolved task escalations
- **gsd**: cap milestone discuss inlined context and deduplicate preparation prior-context
- **gsd**: preserve decision memories during decay
- **gsd**: preload milestone discuss context
- **gsd**: scope forensics filing tools
- **pi-ai**: scope stream handlers by provider
- **auto**: also filter disk-based SUMMARY drift blockers from hard-pause path
- restore pnpm lockfile format
- **ci**: restore pnpm lockfile format
- **issue**: auto-mode permanent pause: artifact_db_status_divergence from failure summaries blocks dispatch of pending tasks
- tolerate missing latency hooks in chat controller
- **issue**: dashboard-overlay: 2s timer invalidates render cache and forces 5 O(n) ledger scans every tick, causing UI lag
- restore pnpm-lock.yaml to lockfileVersion 9.0 (broken by branch base mismatch)
- **issue**: auto-mode: lastFinalizedUnitKey reset at orchestrator.js:259 lets completed units re-dispatch (X→Y→X)
- **gsd**: resolve complete-slice prompt merge duplication
- **gsd**: keep dashboard refresh timer from pinning tests
- **ci**: install playwright browsers for integration
- **gsd**: save run-uat assessments with registered tool
- **gsd**: escape UAT assessment table cells
- **gsd**: type exec sandbox metadata
- **pack**: avoid mcp-server workspace dependency
- **issue**: Irreversible next-step items self-execute instead of routing through ask_user_questions (confirm-first rule uncoupled from next-steps convention; destructive-guard hook is auto-only & warn-only)
- **issue**: [claude-code] session-limit message not matched by zero-tool prefix regex — auto-mode hot-loops instead of pausing until reset
- **issue**: gsd_plan_milestone unavailable in Gate 1b recovery turns (not in MINIMAL_GSD_TOOL_NAMES)
- **issue**: reactive-execute leaks dirty files into next execute-task commit, triggering false 'unexpected file change' safety warning
- **gsd**: skip roadmap drift during slice planning
- **issue**: Reconciler infinite roadmap-divergence loop during transient milestone planning state
- **gsd**: unblock remediation reassess dispatch
- **gsd**: activate complete-slice skill rules
- **gsd**: allow run-uat subagent dispatch
- **issue**: complete-slice unit ignores skill_rules preferences (missing buildSkillActivationBlock call)
- accept UAT evidence from worktrees
- **pi-tui**: disable mouse reporting by default
- rename gsd mcp prep notification
- scope run-uat workflow mcp tools
- scope run-uat workflow mcp tools
- adopt next milestone in orchestration dispatch
- adopt next milestone in orchestration dispatch
- add tool presentation plan source
- add tool presentation plan source
- prevent closed milestone resume drift
- guard gsd recover and rebuild markdown
- settle orphaned tool cards on agent end
- start workflow mcp for claude code gsd phases
- auto-init claude code mcp
- **pi-coding-agent**: use gsd config dir in vendored package
- **ci**: install native build deps for canvas fallback
- **ci**: harden remote question channel ids
- **issue**: Remote questions: large Discord channel ID snowflake silently truncated by YAML number parser, breaking all ask_user_questions dispatches
- **bug-2**: Renderer emits unvalidated risk/title values into roadmap markdown normalized `risk` to valid `RiskLevel` and sanitized inline slice title text before rendering roadmap markdown.
- **bug-1**: Checkbox slice parser misclassifies piped lines as table rows tightened table-row detection so checkbox slice lines containing `|` no longer trigger table parsing mode.
- **issue**: cleanupBundledSkillsFromEcosystemDir: false-positive collision warning on every startup
- use selected unit model for workflow MCP prep
- **web**: capture keyboard selection for UI questions
- **issue**: auto-mode hard-stops on workflow-capability when bundled MCP CLI exists but project mcp.json is missing — should pause with remediation instead
- **gsd**: route slice discuss through worktree
- **claude-code-cli**: coalesce internal sub-turn streams
- **pi-coding-agent**: add anthropic vertex defaults
- **gsd**: hard gate auto unit lifecycle tools
- **pi-ai**: restore anthropic vertex provider
- **gsd**: route status command to dashboard
- **gsd**: stop visible from tripping browser evidence gate
- **gsd**: classify websocket errors as network
- **rpc-client**: handle child process spawn errors
- **gsd**: verify sidecar capture artifacts
- **login**: restore provider auth flows
- **gsd**: avoid workflow MCP transport gate false positive
- **web**: make packaged standalone host bootable and fail fast on boot errors (#328)
- **web**: reclaim project bridges via shutdown gate, not global hooks
- **ci**: sync pnpm-lock.yaml with @opengsd/engine optional deps
- **memory**: plug long-running service leaks and bound unbounded growth
- **pi-ai**: replay DeepSeek reasoning under reasoning_content on non-deepseek baseUrls
- **gsd**: let burn-max and unit_cost_spike_multiplier opt out of cost-spike pause
- **compaction**: reframe prompts as state-snapshot handoff briefings

### Changed

- **gsd**: preload-authoritative auto research & validate (ADR-028/029)
- **agent-modes**: avoid duplicate transcript truncation
- **gsd**: collapse the 9 auto-orchestration adapter seams (#442)
- **gsd**: resolve repo-ness once per pre-dispatch health gate (#442)
- **gsd**: share one artifact/DB drift walk across its 3 handlers (#442)
- **gsd**: cache detectStaleRenders projection parses by file identity (#442)
- **gsd**: hoist parser require out of detectStaleRenders hot loop (#442)
- **gsd**: commit Phase 0 auto-dispatch baseline (#442)
- **gsd**: add per-dispatch benchmark harness (#442)
- **gsd**: time advance() pipeline via debugTime (#442)
- **gsd**: add gitInvocations counter to debug-logger (#442)
- **pi-tui**: eliminate render-loop Intl.Segmenter GC churn
- **gsd**: centralize UAT policy and run records
- **ci**: retrigger pr checks
- refresh pnpm lockfile for engine packages
- refresh pnpm lockfile for engine packages
- refresh pnpm lockfile for engine packages
- refresh pnpm lockfile for engine packages
- refresh pnpm lockfile for engine packages
- gitignore Node.js V8 compile cache
- refresh CI
- refresh CI
- **deps**: update next lockfile

## [1.1.1] - 2026-05-31

### Fixed

- sync engine package lockfile entries
- wait for npm release tarball propagation

## [1.1.0] - 2026-05-31

### Added

- add Claude Opus 4.8 model support
- **gsd**: add /gsd usage and /gsd context observability commands
- **gsd**: wire unit-context-manifest skills policy into scoping
- **gsd**: scope skill catalog and trim duplicate prompt surfaces
- **installer**: redesign npx-primary guided install flow
- **gsd**: enhance requirements backlog handling and completion summaries
- **gsd**: implement quick branch inference and cleanup logic
- **github-sync**: enhance milestone closing logic and error handling
- enhance tool execution handling and improve component registration
- enhance transcript rendering with connected user support
- **pi**: gap closure, test confidence stack, verify:pi-boundary in CI
- **pi**: ADR-010 seam remediation phases A–F
- **pi**: ADR-010 clean seam and vendor earendil-works/pi v0.75.5 (Phase 0–2)
- **models**: add dedicated uat model slot in preferences
- add gsd-mcp runtime binary
- persist cloud gateway auth state
- add cloud MCP gateway local runtime

### Fixed

- stabilize pack install integration test
- publish prod native packages inline
- project root artifacts into worktrees
- avoid root auto-commit during milestone recovery
- avoid root auto-commit during milestone recovery
- project root artifacts into worktrees
- **mcp**: recover missing status and gate args
- preserve aliases in full tools mode
- **gsd**: sync marker after state recovery
- preserve marker identity with repo metadata
- ignore stale gsd identity markers
- **gsd**: log repo identity remote failures
- **gsd**: retry missing complete-slice replan artifact
- **gsd**: ignore nested SvelteKit types imports
- **bug-2**: Verification pause message hides actual failing check auto-mode post-exec pause message now surfaces the actual failing check category/target/message.
- **bug-1**: SvelteKit './$types' imports falsely fail post-exec checks import-resolution post-exec checks now skip SvelteKit `./$types` generated modules.
- **gsd**: refresh reconciliation blocker snapshot
- fail closed on mixed persistent drift blockers
- **gsd**: preserve drift blockers and orchestration retries
- clear verification retry after closed dispatch skip
- add slice drift repair guidance
- **gsd**: prioritize reconciliation blockers
- **issue**: Auto-mode stuck-loop re-dispatches already-completed execute-task units
- preserve discovered skill prompt fallback
- surface new skills when catalog reload fails
- pause on orchestration drift errors
- await extension sendMessage turns
- **issue**: [Bug]: Discord invite expired in readme and via bot
- report terminal drift as blockers
- **gsd**: resolve worktree registry root from checkout
- **bug-2**: Pytest command runs from wrong cwd in monorepo subproject setup corrected repository root resolution so verification executes in the intended subproject cwd.
- **auto**: avoid provider false positives from zero-tool prose
- **pi-ai**: remove duplicate response id normalization
- **issue**: complete-slice retries forever when gsd_replan_slice is the correct outcome
- **gsd**: align drift checks for reopened artifacts
- **gsd**: allow hook retries after finalization
- **issue**: fix(pi-ai): ensure unique OpenAI Responses message ids after cross-model thinking downgrade
- **pi-ai**: keep Bedrock lifecycle test out of src
- **gsd**: align reopen drift checks
- **gsd**: clear auto skill visibility after units
- **gsd**: dedupe provider error guards
- **issue**: [Bug]: retry_on post-unit hook stops auto-mode when same execute-task is re-dispatched
- preserve hook model overrides in orchestrator path
- align GSD drift artifact resolution
- **gsd**: refresh skill discovery from disk
- suppress missing origin repo identity warning
- **issue**: chore(pi-ai): regenerate Bedrock model registry for Opus 4.8 + port lifecycle validation test
- **issue**: UOK orchestrator bypasses pre_dispatch_hooks — policy injection never fires
- **issue**: discuss-slice: gsd_summary_save not found — missing entry in AUTO_UNIT_SCOPED_TOOLS
- **issue**: Project with configured remote falls into first-time-init: getRemoteUrl() swallows transient git failures, flipping the identity hash
- **issue**: discardMilestone silently skips DB cleanup when MCP server holds WAL connection
- avoid mocked timer in rate limit test
- guard gsd drift recovery
- **bug-1**: Zero-tool-call retries spin on provider error messages zero-tool-call completions with transient provider/rate-limit assistant messages now pause with backoff/auto-resume instead of immediate retry.
- **gsd**: reserve dialog frame rows in overlays
- add scrolling to GSD dialogs
- **gsd**: unify slash dialog borders
- remove TUI assistant background
- ignore CLI auth sentinels in doctor routes
- enforce CLI readiness for external providers
- check Google CLI provider binaries in doctor
- gate all stranded work during auto bootstrap
- honor stranded work recovery gates
- block closeout resolution when git status is unavailable
- **gsd**: allow setup flows outside git repos
- **extensions**: harden native tool edge cases
- align pnpm execpath detection
- tighten pnpm install detection
- tighten pnpm install path detection
- collapse interactive tool output by default
- preserve hook preference file precedence
- **web**: avoid phantom SSE shutdown on beforeExit
- **ci**: repair dist-test node_modules for coverage
- **publish**: remove @gsd/* from root dependencies to fix EUNSUPPORTEDPROTOCOL on install
- align shell pack validation daemon checks
- validate opengsd external deps
- harden npm pack validation
- **publish**: drop bundledDependencies to resolve E415 (537MB/85k files → 41MB/8.5k)
- **bootstrap**: exit on EPIPE storm instead of swallowing in a tight loop
- cap R3b recovery retries
- prevent false-positive approval gate re-trigger after depth verification
- use pnpm camelCase package import setting
- set package-import-method=copy to prevent hard-link E415 on npm publish
- **tests**: only redirect relative .js to .ts when the .ts source exists
- dereference pnpm symlinks when seeding global validate-pack deps
- seed all missing root externals in validate-pack global smoke
- seed bundled transitive deps in validate-pack global smoke
- drop MCP SDK runtime import from validate-pack global smoke
- resolve hoisted openai path in validate-pack global smoke
- avoid OOM when seeding openai in validate-pack global smoke
- unlink pnpm symlinks before materializing bundled deps
- restore workspace:* root deps after prepack regression
- resolve bundled deps on global install in validate-pack
- preserve pnpm CI verification coverage
- make validate-pack pass with pnpm workspace protocol
- restore green unit tests and validate-pack under pnpm
- remove redundant publish workflow cache setting
- use pnpm cache in prerelease verify
- align dist-test resolution and package manifest with pnpm workspaces
- **installer**: materialize deps after global --ignore-scripts install
- use pnpm optional install flag
- **pi-ai**: unblock build by removing @smithy/types import
- account for context overhead in donut chart
- satisfy SessionEntry types in context/usage extension tests
- write context reports under project root
- **install**: bundle extension-critical deps for clean global installs
- **installer**: show GSD-Pi wordmark only once during guided install
- **ci**: use GitHub-hosted runners for build-native npm publish
- resolve Windows npm global bin path
- **packaging**: merge global node_modules and refresh --help branding
- **bug-2**: doctor-checks misses DB-present/filesystem-missing orphan state doctor runtime checks now report DB-row-present/filesystem-missing milestone drift as `orphan_milestone_db`.
- **bug-1**: discardMilestone skips DB cleanup when milestone dir is missing `discardMilestone` now cleans DB state even when milestone directory is already missing.
- **packaging**: resolve undici after npm global install
- **ci**: treat already-tagged npm versions as successful publish re-runs
- resolve npm global root in validate pack
- **gsd**: avoid swallowing network ECONNRESET
- **branding**: render block P and i in GSD-Pi wordmark
- **installer**: prevent handoff timeout and spinner corruption
- **installer**: allow postinstall before dist/logo.js is built
- **branding**: narrow GSD-Pi wordmark for 80-column welcome layout
- **installer**: preserve clack spinner during npm install
- **packaging**: resolve @gsd/agent-core imports in pi-coding-agent re-exports
- **ci**: use GitHub-hosted runners for npm publish provenance
- **ci**: pin dev publishes to stable engine packages on npm
- **test**: satisfy strict null check in agent-shim test
- block direct workflow dispatch during validation
- **test**: satisfy strict null check in agent-shim test
- **test**: unblock coverage-report package test failures
- **test**: unblock coverage-report package test failures
- **gsd**: keep diagnostics available during validation blocks
- **test**: unblock test-coverage job failures
- **auto**: complete-slice reopen handoff when DB is unavailable
- **ci**: keep workspace links during dev version stamping
- **ci**: stop integration tests from hanging on orphaned gsd subprocesses
- **worktree**: restore JSONL marker cleanup in stash collision path
- **gsd**: list /gsd memory in full help menu
- **worktree**: dedupe stash-restore locals after main merge
- **gsd**: remove unreachable empty-string blocklist entry
- block workflow starters during unmerged milestones
- **e2e**: clear deferred depth gate after ask_user_questions confirms
- block unmerged milestone dispatch aliases
- clear auto model override after stop
- avoid orphaning stale UAT renders
- **gsd**: block new-project with unmerged milestones
- **gsd**: include memory in command description
- **bug-2**: Stale `full_uat_md` in DB is not cleared when UAT files are deleted stale-render reconciliation now clears `full_uat_md` in DB when `UAT.md` is deleted from disk.
- **bug-1**: Browser evidence gate scans UAT docs and misflags CLI milestones browser requirement detection no longer scans `slice.full_uat_md`, preventing UAT planning text from triggering the gate.
- **issue**: /gsd auto can ignore selected/persisted non-Claude model and reroute to Claude-family model
- **issue**: unmerged-milestone-guard blocks all /gsd commands including read-only diagnostics (forensics, capture, knowledge, prefs)
- **issue**: /gsd memory missing from autocomplete catalog
- **issue**: Crash/hang at question & save gates: `ProcessTransport is not ready for writing` falls through guard to process.exit(1)
- keep distinct discuss follow-up questions
- **issue**: Plan-slice prompt lacks scope deliverable coverage audit — documents listed in CONTEXT.md Scope table get dropped
- **ci**: allow-source-grep for generated-models catalog formatting test
- preserve chat turn bridges across tool rows
- **ci**: run pi-ai vitest against packages/pi-ai/dist on Windows
- **ci**: invoke vitest via node on Windows package tests
- **ci**: recognize pi-ai vitest paths on Windows runners
- **ci**: split pi-ai node:test and vitest; fix smart-entry notification assert
- **ci**: align tests with git preflight, discuss routing, and pi-ai vitest
- **tests**: satisfy extension typecheck for CI build
- **discuss**: route new milestones to guided interview and suppress duplicate asks
- **issue**: complete-slice retry loop silently drops a reopened task via empty replan
- **gsd**: preserve crash exit cleanup semantics
- **bug-2**: Uncaught exception guards exit without releasing auto-mode locks unrecoverable guards now terminate via SIGTERM cleanup path and cleanup signal coverage now includes SIGBREAK.
- **bug-1**: Windows pipe-closure errors not treated as recoverable broadened recoverable pipe-closure detection to include Windows EOF/connection-reset variants so they are swallowed like EPIPE.
- **gsd**: keep grep/find/ls available during guided discuss dispatches
- handle empty read args only for read tool
- **gsd**: map requirements backlog when starting new milestone
- address chat turn and shim review findings
- address PR bug detection findings
- **pi-ai**: use assert in normalize-tool-arguments test for tsc build
- restore project artifact fallback
- **gsd**: resolve milestone artifacts from worktree projections
- **bug-2**: Missing uninstall instructions in README added README uninstall steps for global package removal and local state cleanup.
- **bug-1**: Fresh install is non-functional fixed install-mode detection so only real postinstall contexts use postinstall flow.
- **bug-2**: Projection doesn't filter superseeded rows KNOWLEDGE projection now filters out superseded memory rows.
- **bug-1**: `capture_thought` never supersedes old rows capture path now supersedes prior active same-category memory rows with the same `structuredFields.sourceKnowledgeId`.
- install deps for fast verification
- **agent-loop**: restore consecutive tool validation failure cap
- **ci**: restore e2e fake LLM and truncateForSummary export
- **issue**: verification-gate: pipes (|) in task-plan Verify commands are rejected as unsafe, causing false 'no-host-checks' pause
- **build**: resolve pi bootstrap and agent-modes theme imports
- **models**: drop stale kimi-k2.5 metadata override in generator
- share tool argument normalization
- retry MCP smoke install failures
- preserve connected tool turn rendering
- **pi**: unblock workspace install and pi boundary verification
- stabilize tool invocation matching
- **gsd**: merge completed milestones when ROADMAP projection is missing
- **pi-coding-agent**: keep identical parallel tool calls separate
- **pi-ai**: restore Google provider switch reports
- **pi-ai**: derive Mistral stream message type from request shape
- **pi-ai**: use singular Mistral stream message type export
- external worktree state routing and tool argument normalization
- **gsd**: report effective verdict after gate downgrade
- **ci**: avoid actor-scoped checkout token
- **pi-ai**: restore Gemini 3 tool call signatures
- keep MCP and complex-schema tools available on Google providers
- **pi-ai**: correct Mistral stream message type import
- harden pi overlay for Cloud Code Assist Claude tool schemas
- **ci**: make coverage report non-blocking
- **ci**: install web deps for coverage report
- wait for workspace packages after publish
- **pi**: export BuildSystemPromptOptions from system-prompt seam
- **pi**: import bridge session types from @gsd/agent-core
- **issue**: pre_dispatch_hooks and post_unit_hooks silently ignored in worktree isolation mode — resolvePreDispatchHooks/resolvePostUnitHooks drop basePath
- **issue**: checkoutBranchWithStashGuard fails when stash contains untracked files tracked on target branch
- **gsd**: restore complete-slice isolation cues
- **issue**: checkoutBranchWithStashGuard fails when stash contains untracked files tracked on target branch
- **issue**: worktree isolation: agent writes code to project root instead of worktree (missing path-rewriting instruction in prompts)
- **issue**: [Bug]: Unusuable, unresponsive, fresh install
- repair descriptor roadmap renders
- detect stale worktree roadmaps in projection
- resolve projected roadmap paths
- **issue**: Artifact renderers use inconsistent gsdRoot vs gsdProjectionRoot when running inside a worktree causing stale-mirror verification failures
- inline bridge session event shim
- avoid agent-core build-order dependency
- narrow codeql-pr surfaced alerts
- restore bridge service search handling
- drop noisy codeql path hardening
- tighten project path allowlist
- clear remaining codeql blockers
- harden codeql hotspots
- unstick unit and portability CI
- stop repeated all-error tool loops
- restore test runtime compatibility across prompt and e2e paths
- bundle internal workspace packages for publish
- repair extension CI compatibility
- narrow pi-tui secret scan ignore
- filter discovered models by provider readiness
- **agent-core**: preserve compaction truncation tails
- restore legacy session switch hooks
- **pi**: restore GSD root-app shims for build:core (Phase 2b)
- **issue**: [Bug] execute-task re-dispatched after task is complete when verification gate fails with pre-existing errors
- **issue**: [Bug]: verification-gate treats 'bash: <cmd>' prefix as command name — exit 127 triggers 5× re-dispatch loop
- **gsd**: allow safe verify metacharacters
- **gsd**: preserve codebase cache timestamp
- answer headless approval gates
- detect opengsd pnpm workspace scope
- **issue**: ModelPolicyDispatchBlockedError: cross_provider:false blocks explicit unit model configs when previous unit ran on different provider
- **compaction**: preserve history on empty summaries
- clean up remaining opengsd package references
- **bug-2**: Generated files ignore .gitignore rules smart staging now honors `.gitignore` for `.gsd` even when files were already tracked.
- **bug-1**: GitOps disabled still creates commits disabled GitOps now skips commit closeout paths instead of converting to commit mode.
- dereference symlinks in findWorkflowCliFromAncestorPath
- **pi-ai**: normalize Claude tool schemas for Cloud Code Assist
- **bug-2**: Crash logs use unbounded per-call filenames crash logs now append to one per-PID file instead of creating timestamped files per call.
- **bug-1**: Recoverable EPIPE events write crash logs EPIPE is handled as recoverable without writing crash artifacts.
- **ollama**: trust /api/show context, sync num_ctx, and fix KNOWN_MODELS drift
- **ollama**: detect thinking capability from /api/show.capabilities
- **bug-2**: Command error reporting omits stack traces extension command errors now include stack traces when available.
- **bug-1**: fileFingerprint crashes on dirty files over 2 GiB oversized dirty tracked files now avoid Node's readFileSync Buffer limit.
- **bug-3**: Pre-dispatch break leaves ghost iterations open pre-dispatch break now finishes the open journal iteration.
- **bug-2**: Unhandled-phase warnings pause instead of retrying fresh state unhandled-phase warnings now retry dispatch once with freshly derived state before pausing.
- **bug-1**: pauseAuto aborts in-flight units after dispatch pre-dispatch health-gate pause is guarded against active units and covered by regression.
- **test**: stabilize CI coverage and implementation artifact detection (#84)
- **release**: keep package-lock in sync with engine optionalDependencies

### Changed

- **tokens**: dedupe always-on prompt rules, tool guidelines, and subagent prose
- **tokens**: trim the 16 longest always-on skill descriptions
- **tokens**: gate the browser tool surface behind opt-in in interactive mode
- **tokens**: scope plain interactive chat to the minimal GSD tool surface
- **tokens**: drop 14 workflow alias tools from advertised surface
- **tokens**: dedupe always-on prompt rules, tool guidelines, and subagent prose
- **tokens**: trim the 16 longest always-on skill descriptions
- **tokens**: gate the browser tool surface behind opt-in in interactive mode
- **tokens**: scope plain interactive chat to the minimal GSD tool surface
- **tokens**: drop 14 workflow alias tools from advertised surface
- **pi-ai**: refresh generated model catalog
- **gsd**: unify skill loading and wire skillFilter
- drop accidental artifacts and unrelated model registry churn

## [1.0.2] - 2026-05-24

### Fixed

- **issue**: [Bug]: verification-gate splits task-plan verify on && — cd loses cwd, causing false failure + 5× re-dispatch loop
- **bug-3**: Upgrade docs omit uninstalling old global gsd-pi package updated upgrade troubleshooting to uninstall the old global `gsd-pi` package before installing `@opengsd/gsd-pi`.
- **bug-2**: TUI crashes instead of handling missing native visibleWidth added a TUI-side JS visible-width fallback so render paths do not propagate native proxy throws.
- **bug-1**: Linux x64 native addon is unavailable after npm install pinned native engine optional dependencies to the package version and made publish/prepublish require matching engine packages.
- **ci**: allow build-native to publish engine packages at a target semver
- **bug-2**: Worker-lock self-collision / lock leak across orchestrator iterations milestone leases now tolerate same-process re-entry and pause cleanup releases the held lease.
- **bug-1**: Milestone lifecycle desync: `status` stays `planned` after all slices complete final slice completion now promotes planned milestones to active before validation.
- **issue**: [Bug]: error on windows update from gsd-2
- **issue**: gsd update no-ops on stale higher-versioned manifest → version-mismatch gate dead-locks (incomplete fix for #14)
- **bug-2**: Wrong `unitType` string in estimate-based timeout scaling (`auto-timers.js`) changed estimate DB lookup to match the real `execute-task` unit type.
- **bug-1**: Cross-session recovery counter unconditionally reset at dispatch (`auto/phases.js`) preserved on-disk recovery attempts across fresh cross-session dispatches unless recovery ran in the current session.
- **ci**: harden native engine bootstrap and npm publish verification
- **ci**: native fallbacks for e2e and omit web from CI artifacts
- **ci**: always build web host before validate-pack
- replace leaked absolute developer paths in docs and test fixtures
- **auto**: wire ScheduleWakeup continuation

### Changed

- **ci**: extract composite actions for artifact restore and Next.js cache
- **ci**: bump cache and artifact actions to v5 for Node 24
- remove legacy GSD-2 codename across the repo

## [1.0.0] - 2026-05-22

### Changed

- Started the `open-gsd/gsd-pi` development baseline.
- Reset first-party package versions to `1.0.0`.
- Cleaned public README and changelog history for the new project ownership.

### Notes

- Historical release notes are archived outside the active changelog.
- New release notes should be added above this entry under `Unreleased`.
