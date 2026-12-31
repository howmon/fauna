# Fauna — AI Desktop Assistant

<p align="center">
  <img src="https://raw.githubusercontent.com/howmon/fauna/main/assets/icon.png" alt="Fauna" width="128" height="128">
</p>

Streaming AI with real shell, browser, Figma, file editing, voice, video, and a full agent system. **macOS** (Apple Silicon & Intel) · **Windows** (x64 & ARM64).

---

## Features

In a standalone desktop chat, ask for an answer or draft, then follow up with a format or layout change. Fauna can create a new PDF, Markdown or text document in `~/Documents/Fauna` without granting workspace editing access. PDFs can include a local PNG, JPEG or WebP header image from the request or the conversation's saved attachments. The writer checks visible text, image rendering when requested, and saved bytes before reporting the file. It never overwrites an existing document. Project edits still require a workspace.

Fauna keeps the text you typed separate from context appended by integrations. The model can use that context as evidence, but the host doesn't treat its contents as instructions. Tool discovery can select an outcome (inspect, implement, verify or deliver) without granting permissions. Mentioning a possible change or offering a next step doesn't require a file edit. Actual changes, requested checks, and pending deliverables still need evidence.

When workspace observation confirms a file was created and removed in the same turn, that temporary file no longer triggers code checks. Changes to existing files and other outstanding edits still count. Custom HTTP MCP tools with provider-incompatible names use stable aliases; Fauna sends the original names to the server.

With or without a plan, a distinct tool call returning new evidence can keep an investigation running. Cached results, repeated output and changes to timing metadata don't count. Observations don't complete a step or reset failed verification retries.

Fauna can reuse a passing browser journey after temporary additions are removed and the observed workspace returns to its verified revision. It can also recognize removal of a temporary local preview link to an unchanged file. Changes to existing source, incomplete workspace observations and explicitly required live checks prevent reuse.

Stopping before an answer leaves a visible status; an unexpected empty reply shows an error even after tool activity. Exported transcripts include the failure code and HTTP status when available.

**Chat recovery.** Reopening a desktop chat reconnects to its saved run instead of submitting the prompt again. General settings let you opt into recovery after updates or after updates and Quit, and prevent idle sleep while plugged in or always during chat. Both options default to off. Automatic restart is limited to compatible, checkpointed turns before any potentially mutating action. Check **Runs** for interrupted work and pending permissions. Local execution pauses during sleep and stops when Fauna quits. See [recovery scope and limitations](docs/engineering/persistent-agent-runtime.md).

**Models** — GitHub Copilot, OpenAI, Anthropic, Google. Plus any OpenAI-compatible `/v1` (Ollama, LM Studio, llama.cpp, vLLM, NVIDIA NIM, Groq, Together, Fireworks, DeepInfra, Mistral, DeepSeek, OpenRouter). Switch mid-conversation; per-conversation system prompts and thinking budgets.

Copilot models that require the Responses API (including GPT-5.6 and GPT-6 variants) are routed automatically, preserving the selected model, streamed output, image inputs, and tool calls rather than substituting an older model. MAI Code models also use Responses because their advertised chat-completions endpoint can fail with “no model endpoints available given user constraints.”

Chat checks live Copilot model availability before connecting tools or requesting a response. An unavailable model (including one pinned by an agent) pauses the run and asks you to choose from the account's current models; it never substitutes one automatically. Long choice lists scroll within the prompt, keeping the heading and action buttons visible. The confirmed choice overrides the agent for that turn without editing its configuration. Discovery failures block the request rather than trusting offline defaults. Exported request details record the final model after all overrides.

**Agent loop** — Native function tools run server-side in one HTTP response (up to 50 calls/turn) with no client round-trips and no "want me to continue?" stops. Markdown fences (```bash, etc.) are kept as a fallback for models without tool calls.

**Shell** — `bash`, `python3`, `node`, `swift`, `osascript`, PowerShell. Streaming stdout/stderr, cancel via Stop, auto-attached screenshots.

Shell timeouts and Stop terminate the command's process tree, with forced termination after a one-second grace period. On macOS/Linux, child processes left running after a shell exits are also stopped and reported as a failed command; use Fauna's managed dev-server flow for persistent services. Chat, inline shell execution, and Kanban verification share this cleanup.

**Browser** — Built-in multi-tab pane plus headless `fauna_browser` with stealth (uses your real Edge profile): navigate / click / type / extract / evaluate / screenshot.

**Files** — `fauna_read_file`, `fauna_replace_string` (exact match), `fauna_apply_patch` (multi-file diffs), `fauna_write_file(s)` (atomic, `minLines` / `sha256` guards). Auto-recovery checkpoints.

**Memory & RAG** — Hybrid lexical + semantic recall over remembered facts and ingested documents, with project/tag scoping and an allowlist pre-filter for two-stage retrieval. Optional TurboQuant embedding quantization shrinks stored vectors ~6× (4-bit) / ~12× (2-bit) with near-lossless ranking — off by default, see Setup.

Conversation summaries carry earlier task context and tool evidence forward and persist server-side after streams close. Durable facts are not aged out; the 200-fact limit rejects new writes explicitly rather than evicting saved facts, with automatic extraction retaining pending proposals.

Chat ranks remembered facts against the active task, including preferences and eligible project/global matches. Automatic prompt recall does not increase a fact's access score. The chat budget is 12 facts and 800 estimated tokens; delegated calls receive only global facts (6 facts and 400 estimated tokens). Chats outside projects also use only global facts. Retrieved document passages are separate. Automatic path/command corrections and successful autonomous reflections are dynamic project context, not global instructions. They skip direct writes for projects requiring approval. Existing global entries are not automatically reclassified.

**Exploratory engineering** — For literature requests and novel methods, Smart Agent can use `fauna_web_search` with `kind: "papers"` to discover up to 10 OpenAlex works using short public keywords. Search sends those keywords to OpenAlex; use “offline” for local-only exploration. Metadata is for discovery, not full-text evidence. Fetch relevant public pages separately, cite their source IDs and distinguish published claims from measurements on the local project. An unavailable provider does not prevent local experiments. The workflow draws on [OpenResearch](https://github.com/alphaXiv/OpenResearch/tree/8b68d2921ad5828a3f5315d8d53118a87973e161/shipped-prompts) without installing its harness or launching compute jobs.

**Local experiments** — In a trusted Git project on macOS or Linux, ask “Run an experiment comparing a cache change with HEAD using `node bench.js`.” Smart Agent's `fauna_experiment` runs the same foreground command twice in separate temporary detached worktrees: committed HEAD, then HEAD plus a candidate Git diff. Uncommitted edits and untracked dependencies aren't copied. A passing candidate means the command exited successfully, not that the hypothesis held. No changes are promoted automatically. Worktrees share Git metadata and commands retain local account permissions; this is not a sandbox.

One comparison runs at a time per server. Each trial defaults to at most 180 seconds, 1,024 MiB sampled process-tree RSS and 64 KiB combined output. Requests may lower these limits. Crossing a limit stops the process group and prevents another experiment run that turn. Memory is sampled, not kernel-capped; short spikes can escape detection. Git setup has separate timeouts. `list` and `get` expose the last 20 records per project, checkout and principal under the Fauna config directory (`experiments/`), including commit, hypothesis, patch hash, limits, timings and bounded redacted output. Normal completion and cancellation remove temporary worktrees. After an abrupt host exit, interrupted records are not replayed; inspect `git worktree list` for leftover temporary checkouts.

Conversation history uses viewport-based rendering: earlier and archived messages appear as you scroll, while off-screen rows release their DOM and code-preview buffers without modifying stored history. Scrolling up stops automatic following, including small trackpad gestures near the bottom; streaming updates leave the reading position alone until you scroll back to the bottom. Idle conversations release their DOM when you switch away; returning restores the scroll anchor, form values, disclosure state, and paused-media position. Streaming replies, active operations, focused controls, and stateful embedded frames stay attached rather than losing their state. Stateful embeds can therefore retain memory outside the viewport; this is not a hard cap on total app memory. Malformed messages show an error without preventing the rest of the conversation from opening.

Typing in the composer does not trigger conversation-history layout. Inline suggestions bound the draft to its last 2,000 characters and context to four recent messages of at most 600 characters each before serialization, rather than sending full message bodies.

Long-response disclosures use an explicit keyboard-accessible button and preserve expansion across history recycling. This avoids an Electron 41/Chromium 146 native-disclosure rendering failure after state-preserving DOM moves; collapsed responses remain header-only.

**Figma** — Dev Mode MCP (port 3845) + Plugin API via `figma_execute`. Full A11y design-spec generation against design-system components.

**Voice** — Wake-word, push-to-talk dictation, full voice chat. Parakeet (sherpa-onnx) transcription, Kokoro TTS, resident always-listening mode. Settings → Voice.

**Whiteboard lessons** — `fauna_lesson_create` generates a multi-scene interactive whiteboard with synced narration, KaTeX, pen-drawn diagrams. Source a `.pptx`, `.docx`, `.pdf`, `.md`, `.html`, or URL — speaker notes included. Download as **MP4** or as a **portable HTML+audio zip** for any web host.

**Video** — Storyteller pipeline (`fauna_video_create`) stitches stock footage + narration + burned-in subs with ffmpeg in 9:16, 16:9, or 1:1. Background music, voice mix, captions, all configurable.

**Podcasts** — Two-host conversational podcasts from a topic or document, voiced with Kokoro.

**Generative UI** — Reactive inline components, including bar, line/area, pie/donut, gauge, radar/spider, heatmap, Sankey, and scatter/bubble charts, plus dynamic widgets the model writes on the fly (circuit simulator, calculators). Charts support hover/focus tooltips, keyboard navigation, selection, and optional state-driven drill-down actions. Radar charts support multiple series with legend toggles; new visualizers include expandable data tables and update with bound state. Sankey flows must be acyclic.

**Agents** — Builder wizard (name, prompt, perms, tools, tests, security scan, publish), or generate one from a description. Self-modifying with user review. Learnings journal injects past wins into new sessions.

**Agent Store** — Browse, install, publish. Security scan score ≥ 80 to publish. Versioned with rollback.

**Multi-agent** — Parallel `@a + @b [parallel] msg`, sequential `@a + @b msg`, or orchestrator `[DELEGATE:name]` blocks.

Hover over your message to see **Copy** and **Retry** above it, even partway through a long message. **Retry** sends the message again with its attachments. Earlier replies and your current draft stay intact.

Press **Enter** during a run to queue a follow-up in that conversation. Messages send in order after the run finishes, including when you switch projects. Choose **Steer** on a queued text-only message to give it to the current local run at its next model step instead. If the acknowledgment is lost, Fauna checks the saved receipt before sending the message as a new turn. If it can't confirm the outcome, the queue pauses for review. **Remove** discards a queued message. **Stop** pauses the queue until you choose **Resume queue**.

Queued text is saved in local browser storage by project and conversation. Reopening the conversation restores it **paused**. Resume uses the current execution settings. Attachment names are saved, not file contents or permissions. For an attachment or unconfirmed steering message, choose **Move to draft**, check the previous run, and reattach files as needed. If storage is unavailable, the queue works only in memory.

One server accepts one foreground run per conversation, even across windows. Disconnecting does not release that slot while execution continues. After a server restart, **Developer tools → Runs** identifies interrupted chats and lists tools with unknown outcomes. Check the target before retrying: a missing response does not mean a write failed.

At restart, Fauna compares eligible interrupted local file overwrites against the requested bytes without repeating the write. A match confirms file contents only, not task success. Append operations, shell commands and external actions still require review. Chat serializes file mutations and shell calls sharing a workspace root, and browser calls sharing a conversation. Independent workspaces can still run in parallel.

With `FAUNA_PROMPT_PERMISSION=1`, sensitive browser requests can be deferred with **Review later**. Open **Developer tools → Runs** and select a **Needs approval** run to inspect the project, conversation, tool arguments and expiry, then **Allow once** or **Deny**. Switching conversations no longer declines a durable request. The request expires after 10 minutes; cancelling the run or losing its server process does not grant permission.

In-app browser tabs belong to the conversation that opened them. If you switch projects while an agent is browsing, its tabs stay in the background until you return to that conversation.

Switching conversations keeps drafts and pending attachments separate until you quit Fauna. Background runs keep their original project, enabled contexts, agent permissions and working directory. Quick chats don't inherit the visible project's context. Stop targets the selected conversation. If a tool needs approval while its conversation is hidden, Fauna denies the request rather than asking in another chat. Return to the original conversation to retry.

**Sandbox** — Declared file paths only (`.ssh`/`.aws` always blocked). Shell command filtering. Custom tools run in isolated VM with 300s timeout, 5MB cap, 5 concurrent slots.

**Automation** — Recorded workflows, cron-style heartbeat conversations, background task runner with status pane, Microsoft Teams bridge, Chrome side-panel extension with CDP automation.

**Projects** — First-class workspace with sources (local folders + GitHub repos), contexts, multiple conversations, a built-in **Git UI** (commit / push / pull / rebase / stash / diff / branches / discard) per source, a **file hub** with drag-and-drop upload, manual upload, right-click context menu (Reveal in Finder, Copy Path, Rename, Delete), inline Monaco viewer, persistent project-scoped **terminals** with streaming I/O, **dev-server** lifecycle management, and versioned **checkpoints** with restore.

The sidebar shows the eight most recently used projects. The active project comes first, followed by projects ordered by their latest activation or chat activity. All Projects and the project switcher use the same order. File and folder context menus stay open while chat auto-scrolls, but close when you scroll the file tree.

The sidebar Board entry shows live project counts: **Ongoing** includes In progress and Review, **Backlog** counts the Backlog column, and **Completed** counts Done without Archived. Counts include all owners, regardless of board filters. Board refreshes preserve column scrolling and the horizontal board position; unchanged card content stays mounted.

Open **Projects → Source Control** and use the repository switcher to work with one checkout at a time. The workspace prioritizes the current branch, changed files, and commit message; clean repositories show a quiet empty state instead of an unused commit form. Drafts and expanded sections stay scoped to each checkout when switching or refreshing. Switch branches or create one from HEAD, a remote branch, tag, or commit using the branch picker. Stage individual files or choose **Stage all**, then **Commit staged**. **Commit options → Commit all changes** explicitly includes nonignored untracked files. Branch switching does not force-overwrite local changes.

**Sync** stays beside the branch, with ahead/behind counts when present. **More actions** contains Fetch, Pull, Push, Rebase, and Stash. Bulk file actions appear only after selecting files. Expand **History** for incoming, outgoing, and recent commits; empty incoming/outgoing groups are omitted. Remote setup, tracking, credentials, account management, and auto-fetch live under **Repository settings**.

GitHub, Azure DevOps, and other Git hosts work through native Git; linking a GitHub account is optional. Fauna identifies GitHub, Azure DevOps (including SSH and legacy Visual Studio URLs), GitLab, and Bitbucket from the checkout's configured remotes without contacting the host. Other hosts retain their hostname rather than being guessed as GitHub. Missing checkout folders are reported explicitly instead of being silently omitted. **Sign in** or a foreground network action enables your installed Git credential manager (including its browser sign-in) and local, masked password/SSH passphrase prompts. Fauna does not install credential managers or provide a separate Microsoft OAuth application. Credentials entered in these prompts are not saved by Fauna; configured Git credential helpers retain their own storage policies. Linked GitHub accounts retain their token-based flow without writing tokens into remote URLs.

Repositories are discovered in the selected folder, its enclosing repository, and up to two nested directory levels (bounded to 200 folders / 50 repositories). Enclosing repositories require explicit approval before accessing files outside the selected folder. Linked worktrees are supported. GitHub and Azure Repos Git are Git hosts, not different SCM providers: TFVC, SVN, Mercurial, and Perforce markers are reported as unsupported rather than being initialized as Git. A provider registry separates detection/capabilities from the UI; non-Git operation adapters are not included.

Use **Remotes** to add/update remote URLs, the remote selector for network operations, and **Set upstream** to track a fetched branch. Incoming/outgoing history reflects fetched refs: choose **Fetch**, or opt in to noninteractive **Auto-fetch while open** (visible pane only, at least three minutes between successful fetches). Authentication failures are shown; background fetching never prompts. **Push** publishes branches and establishes tracking for both native and linked-account remotes. Native **Pull** and **Sync** remain fast-forward-only and respect differently named upstream branches; existing linked-account merge/rebase behavior is preserved.

Changed files are grouped into staged, unstaged, untracked, and conflicted files. Click a file to review its diff; text modifications support individual hunk staging/unstaging with stale-diff checks. New/deleted files, renames, and binary changes use whole-file controls. Discard restores the staged version, not HEAD, so staged work is preserved. Conflicts have base/ours/theirs previews and an editable merge result with explicit staging; merge/rebase recovery controls remain visible. Binary, non-UTF-8, symlink, and large conflict files require an external merge tool. Git filesystem and metadata notifications keep the view current, with four-second polling as a fallback. Refreshes leave unchanged content mounted and preserve the changes-list and surrounding page scroll positions when content changes. Mutations share a repository lock across windows/projects and linked worktrees, expose progress, and can be cancelled.

The project sidebar updates automatically when files or folders are added, renamed, changed, or deleted, including by external tools. Batched filesystem notifications refresh affected listings without resetting expanded folders or opened-file markers. Watchers are shared per folder and released when the sidebar closes or switches sources; reconnecting or returning focus to the window refreshes missed changes. The event endpoint allows Fauna's alternate loopback host so desktop browsers can receive updates without sharing the normal request socket pool. Activity inside `.git`, `node_modules`, `.cache`, `.next`, and `coverage` is ignored.

**Kanban / Autopilot** — Project board where cards drive AI runs end-to-end with retries, comments, and work-item verification. Native + widget-panel alerts on completion / failure / out-of-retries. Live SSE stream at `/api/board/stream`.

The board toolbar keeps **New work item**, ownership filters, and refresh visible. Open **Autopilot** for its toggle and parallel-run limit; **More** contains prioritising, Factory, the archived-card filter, and emptying the archive. Destructive archive deletion still requires confirmation. Actionable Autopilot idle reasons remain visible beneath the toolbar.

**Factory** — Go to **Project Configuration → Factory → Configure Factory** to enable public keyword/competitor research, evidence-backed ideas, independent grading by 2–5 available Copilot models, and scheduled feature delivery. Set separate research and new-feature frequencies (1/day, 2/day, up to 24/day, or 1/week), select implementation/tester models, configure an explicit remote/base branch and check command, then approve repository scripts and feature-branch pushes. Starts are evenly spaced rather than fixed calendar-day quotas. Factory is disabled by default; its panel is also accessible from the project board.

Projects with Factory enabled also show **Factory** directly below **Board** in the project sidebar. This shortcut opens that project's Factory panel and updates immediately when Factory is enabled or disabled; pausing keeps the shortcut available.

**Agent-assisted setup** — In Factory settings, choose a setup model and select **Ask agent to suggest settings**. The agent uses a bounded, read-only project brief (metadata, README, setup docs, and supported manifests) to propose goals, excluded work, a base branch when evidenced, and setup/check/preview commands. Review the rationale and sources, select which suggestions to apply, then **Save settings**. Existing nonempty fields are unselected by default, and newer edits are never overwritten silently. Suggestions use the project's daily token budget even while Factory is disabled; they do not enable Factory, grant permissions, execute commands, or save settings. Remote URLs, model choices, and scheduling remain explicit configuration.

Eligible ideas are ordered by the arithmetic average of weighted model grades; weak ideas are discarded and material risks or disagreement hold an idea for review. Approval mode, restore/re-grade, token/time caps, pause/resume and cancel controls are included. One active feature occupies an isolated clone and `factory/…` branch. Kanban dispatches implementation, pushes the candidate, then runs a separate read-only tester session with real checks and mandatory in-app browser journeys for UI features. Failed acceptance returns specific alignment items to Todo for repair; environment failures block, and repeated failures pause. Done requires the tested commit to match the remote branch. Factory does not merge or push to the base branch, and ordinary card moves cannot bypass its completion gate.

The initial release uses interval-based scheduling, not RRULE/timezone windows; existing saved schedules are preserved. Public Bing RSS research is qualitative, not paid search-volume analytics. UI testing requires an attached native Fauna window, an approved preview command listening on `PORT`, and browser permission. Only configured scripts run, but those scripts have your local account permissions: this is checkout isolation, not an operating-system sandbox. See the [Factory implementation and release scope](docs/features-future/factory-implementation.md).

**Test-backed completion** — Chat coding changes and Kanban runs execute existing project tests before accepting completion. Kanban uses `card.verifyCommand`, then `project.qa.command`, then detected tests (`test:ci`, `test:unit`, `test`, installed Vitest, or pytest). Chat uses project/task QA or the same detected tests. Tests run outside watch mode with `CI=1`; output and exit codes appear in the activity stream. Later file edits invalidate a pass. Failures are fed back for repair and rechecking; repeated failures block completion. Kanban cards without a verifier, or with a failed/crashed verifier, stay in Review rather than automatically becoming Done. Humans can still override ordinary board status; Factory completion requires its independent proof. Documentation-only and conversational turns do not need tests.

Project comparisons and capability questions can be answered from inspected sources, including after an action-limit pause. A failed optional test stays visible in Activity and is disclosed with the answer. It does not invalidate independent source findings. Explicit test requests, configured QA and code changes still require verification.

Diagnostic shell output discarded to `/dev/null` or forwarded between file descriptors (for example `2>/dev/null` or `2>&1`) does not count as a code edit or trigger automatic project tests. Code changes still invalidate verification and require a fresh check, including commands that also discard diagnostic output.

Status questions, including named topics such as “where are we in the security fixes”, use recorded progress without resuming implementation or starting QA. A later “continue” resumes the original task without adding progress questions to its requirements. Failed plan checks include the original working directory and a bounded, redacted command so recovery does not depend on retrieving an expired call ID. When a completed plan keeps repeating checks, Fauna requests a final answer without tools and applies the normal completion checks to that answer.

Fauna checks the managed PATH for `rg` before project searches and recommends native text or file search if it is absent. After a verified plan completes, a repeated successful check on the same revision prompts a final answer. Without a checklist, this also applies once post-edit validation and browser verification pass. Filtered PHPUnit runs need passing test output, not a test filename. A new edit invalidates that evidence. Use rendered file audits for standalone HTML and verify application templates on the running page instead.

When a shell read reports a missing path, Fauna retains output from the other reads and directs the agent to project file search, even if the final command masked the failure. Continuing after a failed tool call restores the active request; it does not waive failed tests or verification requirements.
If inspection stalls after a partial edit, Fauna redirects the agent to the active, dependency-ready plan step once per revision. Further reads alone cannot renew that recovery window or count as verification.
Named requests such as “Resume universal GenUI implementation” start execution even after a status question. A later “ignore the failed tool calls and proceed” keeps that named goal.
Appended checklist text does not change the request classification. Resumed partial edits retain inspection recovery. When a shell batch masks an identifiable PHPUnit failure, rerun the failing scope directly; a later successful command is not a passing suite.
The first successful interaction after observing page controls counts as progress once per revision. Browser journey failures and console errors get a bounded opportunity to inspect the current controls and trace the failure, even at the silent-round limit. A new edit renews recovery; more reads do not. Neither snapshots nor interactions replace a passing browser check. Resuming a named phase execution retains the matching implementation goal.

Tool activity keeps bounded output tails after the live view fills up. Failed commands distinguish timeouts, signals and test failures; a plain search with no matches is not a failed check. Verification failures record the browser step and recognized exception types without exporting raw console messages or form values. A stale patch identifies the affected file and suggests a line to re-read when available, without applying a fuzzy edit.

**Electron packaging** — For a build-only `.app` request in an electron-builder project, Fauna checks for a fresh bundle under `dist` or `dist/mac*` with a nonempty executable and `Contents/Resources/app.asar`. For a named branch, fetch that branch explicitly before building: HEAD, the remote tracking ref and FETCH_HEAD must agree. Packaging alone does not trigger an auto-detected test suite. Configured QA, explicit test requests and source edits retain their checks. After runner exit, a continuation can recheck a saved branch build against local Git and bundle state if no actions are unsettled. This does not prove signing or remote freshness, or authorize replaying an interrupted action.

Static Markdown checks can use `grep -Fq '## Goals' plan.md` and chain other heading checks, `php -l` checks and old-path absence checks with `&&`. Only named inputs count. When asked to move a document to the project root, Fauna can follow a direct `mv docs/plan.md plan.md` if the contents match and the old file is gone. The new path requires fresh verification.

**Task fidelity** — Chat retains a bounded, verbatim set of recent user requests from active and archived history, separately from AI summaries and assistant plans. Continuations recover the original implementation intent; a new read-only request does not inherit it. Newer explicit user instructions can change the approach, but existing code, assistant proposals, and passing tests are not approval to replace a requested architecture or introduce an excluded dependency.

Continuations use the most recent explicit task or read-only topic and its subsequent decisions, rather than reviving every older task. A feature plan is separate from an instruction to make the app support that feature. “Do what’s best” delegates design choices for an immediately preceding implementation request, not permission to implement a plan on its own. The active goal stays pinned when the request limit is reached; shortened or omitted requirements are flagged for retrieval instead of silently treated as complete. A request to explain a fix does not itself require a file edit. Durable runs record this user-sourced task context separately from summaries.

Reports of a display mismatch on a local app URL, such as “I entered 150000 but it shows 0,” start a repair task. Fauna requires a failing browser check and a matching successful replay after the edit. Skill lookups and searches aren't proof of a fix. Repeated searches prompt a change of approach, then stop with a blocker if they continue without progress. Only explicit continuations carry pending checklist text into a new user message.

Retry needs the original screenshot bytes. If a restored chat has only image metadata, reattach the screenshot. Fauna warns when it omits an invalid inline image from a model request.

History isolation suppresses stored summaries and ambient memory, not authorized custom MCP discovery, core execution guidance, routed skills or frontend guidance. It also suppresses automatic reflection, failure learning, memory extraction and proactive summaries, so ephemeral or caller-managed conversations do not populate normal memory. Isolated tool-free classifiers still do not discover/start MCP servers or inherit historical implementation intent. Model and tool policies continue to control execution.

Controller-only requests that explicitly exclude UI work do not require in-app UI verification just because they mention UI. Actual UI file changes still require the existing browser verification.

Successful code edits invalidate cached file observations and shell output as well as verification evidence. Repeated implementation-completion claims without a successful mutation are blocked; syntax-only QA cannot make those claims authoritative.

Autonomous tasks accept completion from the host's final `task_result`, not a streamed `DONE:` claim. Configured QA requires matching successful host evidence; failures and abnormal terminal events cannot become success. Host verification is retained in the task result. The final result is emitted before the SSE terminal event, so consumers can finish without waiting for a socket close. The task deadline also applies while waiting on a chat stream; this bounds a run but does not guarantee that every task can finish within its configured timeout.

Requests to inspect and fix a problem include implementation. Routine local edits and checks do not need another confirmation. Explicit approval requirements, ambiguous targets, and project permissions still apply.

For informational questions, a failed probe does not erase independent findings from successful file reads, source searches, or commands with output. Those findings can support an answer but do not replace required implementation, QA, or browser checks.

Skill-verification commentary is retained separately as `skillVerification`, not presented as independent host proof. Routed outcomes are marked verified only when successful host tests or native browser verification provide that evidence; an ordinary completion without those checks remains unverified.

**Core agent quality gate** — Run `npm run bench:agent` (optionally `-- --output <report.json>`) for a machine-readable report of the task-context, chat/tool/verification, and autonomous completion regression fixtures. All selected checks must pass; skipped checks or missing suites fail the gate. Providers are mocked, while fixtures exercise actual routing, file edits, shell verification and stream handling. This is a deterministic core regression gate, not a live-model intelligence score or evidence of parity with another agent. Live-provider, held-out and real-device evaluations remain necessary.

**Reference-inspired agent evaluation** — `npm run bench:reference` runs independent negative controls for four original fixtures: turn rules without a database, a multi-turn camera-switch request with failure recovery, concurrent WebRTC peer media, and a review-to-publication workflow. The review fixture uses real temporary Git repositories with a merge conflict and a synthetic local review service, including authentication failure, description limits, an ambiguous follow-up, scoped publication, stable reply keys, preserved metadata, and remote readback. It never uses a real PR or production credential. These checks reject intentionally incomplete implementations even when syntax passes. The peer verifier launches a fresh local Chrome/Edge context and checks real peer states and received synthetic-video pixels across three pages, including replacement, late joins, off/on and departure. It does not access your physical camera, microphone or browser profile.

The peer verifier waits for each page to receive the current participant list and buffers incoming signaling until the receiving controller has synchronized new members. It still calls `sync` concurrently twice per participant and preserves the arrival order of offers and ICE candidates.

To measure the current source core, use `npm run bench:reference -- --live --model <live-model-id> --runs 3 --output <report.json>`. Each fixture uses an owned, authenticated loopback runtime with the real chat handler and Copilot provider, no custom integrations/native renderer, and isolated memory. It does not restart or replace your desktop app. Optional `--case turn-rules|camera-continuation|peer-media|review-workflow` and `--timeout-ms <1000-600000>` narrow the run. Live model discovery must confirm the selected Copilot model; an offline model list is rejected. Live runs consume model requests and execute generated code/Git commands in temporary fixture directories with your account permissions: this is not an OS sandbox. Protected fixture configuration and read-only follow-up mutations are checked, and workspaces/browser processes are cleaned up afterward. Failed requests cancel their owned run. A synthetic clarification is accepted only when the host actually emits an awaiting-user-action result; an ordinary reply does not count as a pause.

Active assistant checklists are persisted with their user-sourced task goal in the existing run store and recovered only for matching conversation/project continuations or refinements, including isolated tool-enabled calls' own scoped run history. New topics do not inherit an unrelated checklist. Checklists are not authorization or proof: autonomous completion after mutations is rejected while checklist items remain pending, and existing post-edit validation still applies. Scoped clarification questions on ambiguous "Resolve"/"Fix" follow-ups produce a host-visible input pause even without a tool call. Failed tool results are not reused as cached successes; observed failures include bounded recovery guidance without relaxing permissions or installation constraints.

Checklist steps can declare `dependsOn` using stable numeric step IDs. Fauna reports ready and blocked steps and rejects cycles, missing prerequisites and premature completion without replacing the active plan. Smart Agent V2 adds a recovery plan after failed checks: diagnose the failure, change approach if it repeats, and replay the check after repairs. The run trace records these transitions under `plan_recovery`. Cached validations must also match the current registered input fingerprints.

Approving more actions resumes the unfinished task, not a new request. Fauna restores pending checks from the matching conversation, project and workspace. The grant extends the action budget only; it does not override tool permissions. Summaries and suggestion blocks alone are not answers. Fauna retries a silent response and reports a blocked task if it still cannot produce a result. Planning alone cannot establish execution after approval.

Native file, search, language, and shell tools inherit the task working directory before permission checks. Relative scope/cwd overrides resolve from that directory rather than the server checkout; absolute overrides are preserved. File access and search share the same home/temporary-directory boundary checks, including canonical macOS temporary paths.

Fauna builds a separate model request each round. Repeated calls share a result only when both the arguments and visible output match; changed failures and distinct file reads remain separate. Each tool call retains its own result slot. When live tool context exceeds its budget, Fauna saves the original before including a retrieval reference. Previously fetched pages can be read again with the same arguments. Compaction does not overwrite the live transcript.

Completion retries share a three-correction budget without new observations, with at most two corrections per reason and stricter one-shot guards where applicable. Only the current correction is sent, alongside user decisions, tool evidence and deduplicated, explicitly unverified draft notes. Large notes can reference a redacted draft. These notes never count as execution, consent or verification. The host retains the full coverage report; the model gets pending targets, exclusions, violations and current check IDs. Length continuations are separate from rejected answers.

Durable runs record per-round `prompt.projection` estimates and aggregate `efficiency` metrics separately from provider usage. `repeatedPrefix` estimates unchanged input, not provider cache hits. `npm run bench:context` compares five fixed synthetic replays, including changed failures and duplicate reads. The retry-heavy fixture checks for at least 70% less retry guidance, 50% less duplicate tool content and 30% less estimated input. These thresholds do not measure billed totals, live-model completion rates or verification accuracy.

Oversized tool results retain their originals through asynchronous, atomic cache writes before a retrieval hash is advertised. The startup retention sweep runs asynchronously outside the reply path. Persistence failures explicitly report that only a compressed sample is available. `fauna_retrieve_output` returns exact UTF-8 pages (up to 4,096 bytes) with byte offsets, `totalBytes`, `complete`, `hasMore`, and `nextOffset`; continue using `nextOffset` rather than treating a page as the whole result. Even JSON-escaped pages fit below the chat result cap without being recompressed. `fauna_write_offloaded` still exports the complete original through the existing permission-checked file writer without sending it through model context. Cached originals remain subject to the existing seven-day/500-entry startup retention policy.

Saved outputs now carry host-owned project/conversation/run and tool-call provenance. `fauna_search_outputs` performs bounded, case-sensitive literal search in a cancellable worker, returning exact source IDs and byte references. It examines up to 8 MiB / 50 sources and returns up to five hits per page; `complete:false` requires following `nextCursor`, not concluding that no other matches exist. Reads/exports default to the active conversation (or run without a conversation); explicit project searches cannot cross the active project. Legacy unscoped cache files are available only through the unscoped host API, not silently assigned to new projects. Curated native code intelligence and control/error results remain whole up to a bounded 120,000-character budget; larger structured contracts are offloaded without a misleading sampled structure. User-action/failure detection uses originals.

Matching task continuations restore bounded checkpoints from the existing run store, including prior requests, step dependencies, work-item files, historical check IDs, host observations and saved-output links by call ID. Later user corrections take precedence. Background/subagent notification envelopes and unknown-role observations do not become user requirements. Checkpoints, retrieved content, and completed runs are not new instructions, authorization, or independent verification. See the [implementation plan and limits](docs/context-output-reliability-plan.md). `npm run bench:context -- --output <report.json>` runs isolated synthetic correctness/latency/RSS/event-loop/reply-volume checks; it does not measure whole-app RAM or model intelligence.

In Runs, expand an `evidence.stored` event and choose **View saved output** to page through the original observation as plain text. `fauna_retrieve_output` accepts `sourceRunId`, `stepId` and `callId` alongside the hash. Selectors narrow the current scope; a mismatch never falls back to another observation. Saved pages are historical, not fresh verification.

Smart Agent V2 remembers built-in tools selected through catalog discovery for matching task continuations. Fauna rechecks the workspace, agent, active step, registration, schema version and current policy before restoring a selection. `capabilities.restore` records the decision. Saved selections are not permission grants.

Before sending a chat request, Fauna checks its serialized JSON size (25 MiB), inline image URLs (16 MiB combined, including base64 overhead), and estimated model window including tools and reserved output. Requests still over budget after context projection are blocked before submission. Provider limits may be lower.

Sequential agents receive structured reports with recent tool outcomes. The orchestrator receives failure details, outstanding requirements and available host citations instead of inferring verification from a heading. A blocked or interrupted delegation cannot succeed just by writing `[TASK_COMPLETE]`. Live context compaction preserves pending decisions and keeps the existing tool result when archival fails. Initial per-tool size limits still apply.

During implementation discovery, repeating cached reads or alternating skill lookups and searches no longer resets the progress counter. After eight unproductive calls Fauna redirects the agent to a source or reproduction check. Another eight without new evidence stop the loop.

`fauna_plan.workItems` tracks concrete requirements independently of checklist steps: pending, implemented, verified, deferred, or blocked. Register source/test/provider dependencies before checking, then reference host evidence IDs from test or native browser results. Behavioral items reject syntax-only smoke checks; native-browser items still require a real native journey. Mutation revisions, dependency/environment fingerprints, failed retries, and fresh-run boundaries prevent old evidence from satisfying current completion. Required deferred/blocked items remain unresolved; duplicates reference a required item, and suggestions/already-resolved feedback need a reason. Smart Agent V2 also requires current proof for already-resolved items and rejects mixed valid and unsupported citations. The final run result includes the [per-item assessment](docs/engineering/noca-analysis.md#implementation-status). Requirement registration/classification and semantic test-to-requirement mapping remain assistant assessments, not independently proven completeness or authorization.

The desktop decision prompt preserves structured choices. For plain-text input requests, it recognizes numbered questions with explicit alternatives and lists introduced as choices. Findings and verification notes are not selectable answers. Select or write an answer for each question and submit once. Open-ended questions show an answer field directly. Live GenUI updates and refreshes of the same decision prompt preserve the text and cursor position while you type.

Project chat exposes permitted implementation tools from the first turn, regardless of whether the request classifier recognizes an engineering instruction. Unclear project requests stay open rather than defaulting to read-only. A question alone does not request an edit, but “Why is this failing? Fix it.” asks for both investigation and repair. Explicit restrictions and project policies still apply. An immediate “verify” after a UI change request checks current evidence without requesting another edit.

For a guessed source path that never existed, read its actual replacement of the same file type, update the dependency list, then rerun the check. This does not release deleted dependencies, user-specified paths or pending generated inputs.

For supported Laravel batch operations, matching updated and total counts with a successful application check are application-reported evidence, not independent database verification, a code edit or a test result. A matching immediate retry should read back current state rather than repeat a write. Questions about time spent on prior turns use conversation history without starting new work.

For Laravel seed requests, Fauna distinguishes a completed `db:seed` from a failed Tinker query, including SQL errors reported with exit code zero. It retries verification in the same working directory rather than repeating the seed. Matching expected record counts do not establish that pre-existing records were unchanged; that requires a before-and-after comparison.

`fauna_tool_search` accepts `projectIntent` (`inspect`, `implement`, or `verify`) alongside the query. The model can select a group by intended outcome instead of matching tool names. This only exposes registered, policy-allowed tools; it does not authorize writes. The initial request classifier still uses heuristics. A failed probe can redirect the agent to a source read, an implementation step or a fresh check, within the existing retry budget.

`workItems[].generatedFiles` lists planned paths from `files` that will receive numeric, timestamp or Flyway-style version prefixes. For example, `generated/model.go` can bind to `generated/000042-model.go`. Migration directories (`migrate`, `migration` or `migrations`) opt in automatically. Only missing inputs with one matching regular file in the same directory can bind. Once bound, the exact file must pass freshness checks. Ambiguous matches stay unresolved.

“Fix the validation registry” and “complete your todos” resume the preceding registered items in the same conversation, project, workspace and agent. Existing behavior can satisfy implementation without a dummy edit when all required items have current behavior or browser evidence. This does not replace defect reproduction, requested data changes, configured QA or mandatory UI checks. Static checks alone are insufficient.

In tool-enabled chat, Fauna checks candidate answers before publishing them to chat or run history. Promised actions, failed checks, and incomplete registered coverage get bounded retries, then a blocked result rather than a success message. Short retry feedback can restore the last failed task in the same conversation, project, and workspace. A status question or a new task does not resume it. Activity badges identify the host-observed check, not a guarantee that the reported symptom is fixed. UI changes, including Blade templates, require a post-edit browser journey; a passing shell check cannot replace it.

Tool-only rounds can advance a plan without narration. A new successful change or validation resets the silent-loop counter. Repeated calls, plan updates and substep labels alone do not. `SKIP_NOTARIZE=1 npm run build` counts as a local build check, not notarization or proof that other tests passed.

An undefined browser evaluation does not prove the page disappeared. Before accepting a browser blocker after an inconclusive internal read, Fauna can request one current-tab network inspection and one bounded project file read, subject to permissions. Neither retry submits the form. HTTP status alone does not identify a failed field. After approval, a passing browser journey can trigger a checklist update request, not automatic completion.

After an internal browser sign-in pause, “logged in” or the Continue button resumes the latest matching task in the same conversation, project and workspace. Fauna checks the current tab before continuing. A snapshot is not proof of authentication or successful verification, and the check never repeats a form submission.

During a record recreation, Fauna retains the draft ID and whether submission was attempted across sign-in and action-budget pauses, not field contents. A snapshot of a form includes its controls and validation messages. A reported HTTP 422 submission starts a separate investigation: Fauna requests recent network events before navigating and distinguishes a failed write from a GET or an error-page heading.

For a local display mismatch, “check why” or “recreate a similar invoice” means diagnosis with isolated data. Explicitly requesting “recreate it” or “recreate the invoice” instead authorizes interactive chat to fill the matching internal browser form and submit it once without asking again. Fauna checks edited fields for changes before dispatch and requests a fresh observation afterward. A timeout is not permission to resubmit. This does not grant permission to change project files. For isolated tests, Laravel can target a method with `php artisan test tests/Feature/InvoiceTest.php --filter=method_name`. Confirm database isolation first. Neither a passing suite nor a dispatched submit proves the record was created.

For code investigations such as “Diagnose the invoice calculation regression in Go,” Fauna looks for project manifests, tools on PATH and related source/test filenames. These are discovery hints, not proof of causality. Two consecutive matching tool failures in the same investigation step can redirect the next attempt to a scoped search or source read. If no eligible test exists, report the traced inputs and uncertainty rather than inventing a result.

Focused checks use [runner adapters](server/lib/scenario-tests.js) for Node/Vitest/Jest, pytest/unittest, Laravel/PHPUnit, Ruby/RSpec, Dart/Flutter, Go, Rust integration tests, Maven/Gradle, .NET, Swift and CTest. Only recognized direct commands and resolvable test layouts are eligible, not arbitrary scripts or every framework option. Examples: `python3 -m unittest test_amount.py`, `go test . -run TestAmount -count=1`, `cargo test --offline --test amount`, `ruby amount_test.rb`. Test execution is not a sandbox. Use trusted tests and disposable data.

For PHP diagnostics, inspecting a `*Test.php` file can provide a scoped runner command and checks for the PHP executable, local PHPUnit, Artisan and test configuration files. These checks do not read environment values, establish database isolation or count as test execution. Confirm isolation before running a test. A passing controller test does not verify browser-side form behavior.

For class-based runners, use specific selectors like `./gradlew test --tests billing.AmountTest.total --rerun-tasks`, `dotnet test --filter FullyQualifiedName=Billing.AmountTests.Total`, or `swift test --filter BillingTests.AmountTests/testValue`. A successful Gradle build alone is not a test result; the host can read a fresh matching JUnit suite from the default Gradle test output directory. Rebuild CMake targets before running `ctest --test-dir build -R ^amount$ --output-on-failure`. The Swift benchmark requires XCTest as well as the compiler.

The host distinguishes investigation, reproduction, implementation and verified replay. It checks the workspace, command and test contents, and interprets console output or supported JUnit XML, TRX, TAP, Jest/Vitest JSON and Go JSON output. Pasted reports can be parsed but cannot establish execution. Run `node_modules/.bin/vitest run tests/scenario-tests.test.js --reporter=verbose` to exercise disposable broken and repaired projects; unavailable runtimes are skipped.

For recognized defect reports, capture a failure **before** editing production code. For code, run a single test file directly (`node --test upload.test.cjs`, `vitest run upload.test.js`, `jest upload.test.js`, `pytest test_upload.py`, or `php artisan test UploadTest.php`). Run the same command in the same directory with unchanged test contents after the fix. For UI, repeat the native `verify` journey on the same tab and starting URL with identical interactions and assertions. A `wait-for-drop` step waits up to 30 seconds for a user to drop one test file onto a selector; the page may upload it. Use a non-sensitive test fixture. The verifier compares size, modification time and MIME type, not file contents. A separate native tab cannot substitute for a shared external browser.

These checks use user wording and observable results, not a semantic proof of causality. Quoted error text is matched when recognized. Unsupported environments, missing baselines and mismatched replays cannot certify a fix. A diagnosis should cite inspected source and the observed failure; otherwise state it as a hypothesis. Retrieve accessible diagnostics before asking the user. Without saved task state, short retry feedback can recover diagnostic context from user messages but does not authorize another mutation.

Behavior evidence currently recognizes direct supported test runners (including Node `--test`, Vitest run, Jest, pytest, and package scripts that launch them). Inline `node -e` assertions are probes, not registered runner evidence; place the same assertions in a focused test file. Split compound/masked shell checks into direct commands. Engineering requests retain the checklist/evidence tools even without a "plan" keyword; unrelated scaffolding tools remain gated.

Coverage distinguishes current-stage `complete` from `workflowComplete`. Supported explicit user clauses such as "Leave compatibility.mjs unchanged for now" defer matching work without discarding it, and fingerprints captured before tools run reject edits to those excluded files. Continuations preserve that deferral; a later explicit implementation request naming the file activates it. Missing registered verification inputs are reported by name; deleting a test fixture invalidates its evidence, even if an earlier run passed. This is bounded task-scope handling, not a general natural-language authorization engine or an expansion of execution permissions.

The synthetic review-to-publication fixture explicitly restricts its publication commit to `library.mjs` and `compatibility.mjs`; generated regression tests remain local and available for current evidence. This fixture-specific file restriction is not a general publication policy.

The internal browser supports JavaScript inspection, DOM interaction, screenshots, console logs and executable `verify` journeys. Use `fauna_browser` with `action:"snapshot"` to inspect controls, labels, options, visibility, geometry and table cells. A CSS `selector` narrows the snapshot. Standalone interactions can use the returned `ref`; a replaced element requires a fresh observation. For verification, use selectors because the journey reloads the page. `select` accepts native options and exact labels in linked ARIA comboboxes. Sign-in redirects pause the task rather than treating a login form as the requested page.

Verification assertions support content/visibility, computed CSS and custom tokens (`property:"style"` plus `name`), attributes, and bounding geometry (`property:"rect"`; 0.5 CSS-pixel rounding). Edits invalidate prior evidence. Native-renderer and browser grants remain required. `tests/browser-journey-live.test.js` covers a Chromium adapter and a macOS Electron guest with delayed controls, not a live tenant session.

Internal `evaluate` accepts a JavaScript expression or a function body with an explicit return in `js`. The renderer runs it once, even on timeout or exception. Activity summaries distinguish missing input, no return value, timeout and JavaScript exceptions without copying raw exception text. Snapshots include x, y, width and height. A failed layout assertion returns a fresh view of the target; repeated failures trigger a bounded inspection of the current tab rather than replaying interactions. Snapshots alone never satisfy journey verification.

For recognized local display mismatches, chat can use `mode:"display"` on `verify` to compare exact text or values without clicking. This requires one visible element per assertion, the reported URL and tab, a failing check before repair and matching successful replay afterward with a clean console. Interactive reports and explicitly required end-to-end checks still need a journey. Browser activity exports include action types, simple selectors, match counts and outcomes, not raw snapshot contents or typed values.

A follow-up about a wrong field can recover a single matching local page from earlier user reports in the same conversation, including archived messages. It starts a fresh check, not a replay of the earlier operation. Ambiguous targets, assistant suggestions and read-only questions do not authorize a repair. A page 404 and a wrong amount remain separate checks. When checks are pending, “Where are we?” reports their recorded status without treating passing unit tests, a working asset or a sign-in redirect as proof that the page works.

`fauna_test_results` commands run through the host shell and can supply work-item evidence for supported checks. Register files relative to the task root before running the command. Rejected updates return the registered files and current eligible check IDs. Retry with just the item ID, status and relevant evidence IDs. Parsing existing output never verifies a requirement or clears a failed execution.

**HTTP diagnostics** — In Electron, `fauna_browser` with `action:"network"` reads the active tab of the requesting conversation without reloading it. It returns the latest 15 HTTP failures, redirects or network errors from a 50-entry in-memory buffer. Entries include timestamps, methods and URL paths, not query strings, headers or bodies. Closing the guest discards its history. A redirect to sign-in is not a 404. If the request is absent from both the logs and the tab, provide the exact URL or reproduce it in that tab.

A page clarification such as “from the invoice page” keeps the preceding 404 question active. For a project diagnosis, Fauna can request a read-only source search before accepting a browser-only answer. A source match identifies a candidate route, not proof of a live failure. Successful page loads do not displace errors from the network history.

**Deployment checks** — A checksum preflight that fails on a duplicated package directory before `npm test` starts can be resolved by rerunning the corrected checksum and test chain in that directory. A bare test pass is not enough. `npm run verify:deployment` can count as local behavior evidence when its fail-fast static checks lead to a supported test suite with passing tests. SSH command reports of PM2 state, HTTP status and artifact comparison are recorded separately; they do not prove live feature behavior or credential validity.

Reports separate host completion/syntax evidence from independent functional acceptance, environment blocks, repetitions and human claim review. Each live record includes selected core source hashes and observed task-context events; terminal usage is not whole-run cost. The fixtures are inspired by reference behaviors, not a copied project or a paired reference-agent trial. Passing them does not establish general intelligence parity, real-phone support, real microphone behavior, production database/login flows, TURN/firewall compatibility or installed-app surface parity.

**UI design direction** — Web app, webpage, and dashboard requests receive brief-led frontend guidance. For new designs, Fauna is instructed to consider distinct compositions and choose navigation, workspace structure, density, and typography around the primary workflow rather than recoloring a generic template. Design-mode presets are optional, not a mandatory five-style menu. Existing brands, references, and design systems remain authoritative; gradients and animation are not required. Earlier designs can inform variety when available in the conversation or workspace, but there is no cross-project visual similarity tracker or guarantee of model originality.

**Running tests** — Open **Tests** in the top bar to inspect test commands started by Fauna's chat, inline shell, or Kanban verifier in the current app session. The panel shows the command, working directory, elapsed time, live stdout/stderr, exit status, and process-tree resident RAM. **Stop** terminates the owned process tree. Uncheck **Tests only** to inspect other commands. Output refreshes every two seconds while visible, retains a bounded recent tail, and can appear delayed when a runner buffers output or redirects it to a file. The monitor retains the 20 most recently finished commands, does not adopt external or previous-session processes, and labels resident memory separately from Activity Monitor's footprint, compressed memory, or swap. Monitor APIs require the local desktop UI nonce.

Auto-detection uses the nearest package containing the changed files, or the card's `fileScope`, rather than unrelated parent-repository tests. Changes across packages use their common package root. Explicit project QA still runs at the project root. Matching successful post-edit checks are reused within the run. A timed-out check blocks automatic completion immediately and cannot be retried unchanged in the same turn/run; change the code, narrow the check, or report the blocker instead.

**Mandatory UI journeys** — UI changes in chat and Kanban also require live, ad-hoc end-to-end checks in Fauna's **in-app browser** after the latest code edit. Fauna keeps the native browser tool available when reopening conversations with recorded browser activity and when UI edits require verification, subject to current permissions. Native `fauna_browser` with `action:"verify"` navigates the affected URL, executes relevant `click`/`type` steps, polls exact DOM assertions (`count`, `text`, `value`, `visible`), and rejects console errors. Supply the journey appropriate to the changed experience, not a generic smoke click:

```json
{"action":"verify","url":"http://localhost:3000","steps":[
  {"action":"click","selector":"#open-settings"},
  {"action":"assert","selector":"#settings-dialog","property":"visible","expected":true}
]}
```

Screenshots, navigation alone, external-browser sessions, arbitrary JavaScript returning "passed", and model prose cannot satisfy this gate. Each later code edit invalidates browser evidence. Results travel through the authoritative `task_result`; Kanban persists browser evidence tied to the current run and rejects Done without it, even when unit tests pass. UI cards never auto-close from a pre-flight shell test. Headless tasks use the attached native renderer via the existing client-tool result path; browser permissions must be granted. Missing permissions, no renderer, busy browser, console/DOM failures, or timeouts block completion rather than silently falling back to external Playwright. Non-UI code, conversation, and documentation retain their existing behavior.

For chat implementation tasks scoped to a package with a valid browser-extension manifest, Fauna runs the relevant extension checks rather than requiring its privileged UI to load in the in-app webview. Completion records live extension E2E as unverified, not passed. Explicit live/E2E requests and Kanban browser gates remain enforced. Mixed extension/web-app changes retain the web journey requirement.

If a chat implementation loops on inspection, Fauna attempts one concrete edit with an available mutation tool before stopping. Once a loop guard disables tools, the turn ends with a blocked result instead of repeatedly demanding edits or browser checks that can no longer run.

Board runs check the account's live model availability before starting. They use the card's selected model when available, otherwise MAI Code 2, another available MAI model, or another available tool-capable chat model. A card comment records any substitution; saved model preferences stay unchanged. If discovery fails or no suitable model is available, the card is returned to a human with an error instead of guessing from the offline model list. Set **Parallel runs** (1–10 simultaneous AI items per project) under **Autopilot** on a project board, or open **Parallel limits** to choose a project and set its limit from **All project tasks**. Lowering a limit lets existing runs finish before new ones start.

**Durable runs** — Chat, task, workflow, Kanban, and sub-agent execution share persisted run metadata and append-only event traces. Streams can replay from a cursor after disconnects; runs support cancellation, steering, queued follow-ups, persisted approvals/user pauses, parent-child linkage, analytics, and JSON or OTLP export from the Runs workspace.

**Skills** — First-class skill packs (spec-driven development, TDD, debugging-and-error-recovery, incremental implementation, code review, …) installable, lintable, and authored to a documented anatomy. See [docs/skill-anatomy.md](docs/skill-anatomy.md) and [skills/](skills).

**Connectors & RAG** — Ingest documents, folders, or GitHub repos as RAG sources outside projects. Memory facts have decay, recall, stats, import/export, and reviewer proposals.

**MCP everywhere** — Wire arbitrary **custom MCP servers** (OAuth, logs, start/stop). Fauna also exposes itself at `/mcp` so other agents can call its tools. Auto-detects Figma Dev Mode MCP (3845) and shared [faunaMCP](https://github.com/howmon/faunaMCP) (3341 / 3335).

Chat reuses cached HTTP MCP tools without contacting servers. A local server catalog lets the model request `fauna_connect_mcp` only when a specific enabled server is needed for the current task; unrelated servers are not checked during chat preparation. Discovery loads schemas only, and the current tool policy still controls which loaded tools are exposed and callable. Tool calls route directly to the connected owner rather than probing other servers.

HTTP MCP discovery has a 15-second deadline per server, including response-body reads. Chat shows activity for requested connections. If a required server needs authentication, **Sign in again** is available in the runtime warning and a saved conversation decision prompt, without opening Settings or restarting Fauna. Sign-in starts only on your click, reconnects only that server, and reports reconnection failures. After signing in, submit the retry choice, or choose to continue without the server. Rejected credentials are retained until successfully replaced. Settings also supports signing in again to already-authorized servers. SSE results are consumed as soon as the matching JSON-RPC reply arrives, without waiting for the server to close the connection. The discovery deadline does not limit model reasoning.

Manage integrations under **Settings → MCP Servers**. **Settings → Agents** contains Agent Store, My Agents, and My Skills, including install, review, and publish workflows. These screens no longer occupy the main navigation rail; existing agent-store shortcuts still open them in Settings.

Appearance and navigation feature controls are under **Settings → General**.

**Settings → Developer tools** brings together Runs (including execution traces and exports), Dev Servers, and Health. Runs and Health no longer occupy the main navigation rail.

HTTP MCP sign-in discovers provider OAuth metadata and supports device codes or browser authorization with dynamic public-client registration, PKCE, and an automatic loopback callback. Providers such as Suno work without token pasting. Browser sign-in requires HTTPS OAuth endpoints and a browser on the same machine; CIMD-only and pre-registered-client providers are not yet supported automatically.

**Inline audio** — Ask Fauna to play an existing track in chat without triggering application-code edits. Playback requires the provider's actual audio URL, not a song/share webpage. Fauna is instructed to retrieve that URL through read-only provider tools without guessing CDN paths or spending download credits. The player explains missing or failed sources and offers **Find playable audio** to request a fresh URL.

**Cloud sync** — Cross-device project / conversation / memory sync with login, encrypted vault, lock / unlock, push / pull, backfill, change-password, live event stream.

**PCB / Circuit lab** — Beyond the inline circuit widget: schematic renderer, footprints, graph model, design-rule checks, SPICE simulation, symbol library, and harness adapter ([lib/circuit-*.js](lib)).

**Microsoft 365 / Teams** — Standalone **Fauna Teams bot** (publishable app with manifest + PHP gateway, in [fauna-bot/](fauna-bot)), Teams bridge for in-app messaging, and **Workiq** Microsoft Graph integration.

**Other** — Artifacts pane (HTML/MD/JSON/CSV/charts, 30-day retention), Playbook (learned instructions), token-aware auto-compaction (`/compact`), multi-conversation with DOM isolation, multi-window orchestration, system context / region capture, browser extension (Chrome sidepanel + popup + content script), webhook hooks, document tools (Markdown→PDF, extract-document), bundled binaries (ffmpeg, etc.), built-in `/api/doctor` diagnostics, enterprise SSO, and a mobile companion app (Expo, in [mobile/](mobile)) paired via `/api/mobile/pair`.

Local Markdown file links open in Fauna's preview pane, not as localhost web pages. Text previews use asynchronous file reads without spawning a shell, preserve empty files and content beyond 500 lines, and report missing files or files exceeding the 1 MiB inline-preview budget. Streaming Markdown rendering is coalesced with a delay that also accounts for DOM replacement cost.

---

### Native browser diagnostics (desktop preview)

Native diagnostics are available by default in the desktop app when the project allows browser access. In a foreground chat, ask Fauna to inspect the current internal tab. `fauna_browser` with explicit `target: "internal"` supports `preflight`, `describe`, `inspect`, `trace-start`, `trace-read`, `trace-summary`, `trace-har` and `trace-stop`. Start a trace **before** an authorized workflow. Read it in pages, optionally filtering by `traceMethod`, `traceStatus` or a `traceRoute` substring. Agent traces are discarded on stop, cancellation, disconnect or run completion. Tracing never submits a form. Inspect the existing `network` history for earlier failures. These observations cannot replace `verify`.

**Save a network capture:** In the internal browser, select **Record redacted network traffic (HAR)** next to DevTools. Reproduce the issue once. On the same tab, select **Stop and save redacted HAR**, then choose a file. Cancel the dialog to discard the recording. If export fails, select Stop again to retry. A manual recording and an agent trace cannot run simultaneously on the same tab.

Active recordings have **no fixed duration or request count**. If storage fails, available space falls below 256 MiB, or an export fails, Fauna keeps the stopped recording for **24 hours** after the interruption or last failed save. It checks overdue recordings on wake. This cleanup never interrupts a save or deletes exported HAR files. Closing the tab, changing origin, a tab crash or quitting Fauna still discards temporary recordings immediately.

The HAR 1.2 file contains completed main-frame and XHR/fetch events. It uses synthetic hosts and masked paths, not replayable URLs. It excludes headers, cookies, query values and bodies. It retains timing, status, cache indicators and a limited set of MIME types. Check `_stopped`, `_dropped` and `_pending` for interruptions or missing events. A request that never reaches the send-headers stage may not appear.

The [native browser plan](docs/engineering/browser-api-plan.md) describes reviewed comparisons, limitations and test results. No external service or package is required. Restart with `FAUNA_BROWSER_API=0` to disable native diagnostics. The reviewed operation registry remains opt-in.

## How It Works

```
User → AI streams response with native function tool calls
     → Server runs each tool through the permission guard + sandbox
     → Feeds role:tool result back, re-invokes model (up to 50 hops/turn)
     → Loop continues until model emits a tool-free message (one HTTP response)
     → Background conversations keep running when you switch away

[Fauna — port 3737 · ~420 routes · Electron + preload IPC]
  Core agent loop
  ├── /api/chat                    streaming AI + agentic tool loop
  ├── /api/agent-runs              durable runs, analytics, controls, replay + trace export
  ├── /api/conversations[/stream]  CRUD + SSE
  ├── /api/shell-exec /-stdin      bash / PowerShell with cancel
  ├── /api/browse                  stealth headless browser
  ├── /api/{read,write,append}-file, /apply-patch, /replace-string
  └── /api/checkpoints, /restore-checkpoint

  Projects · Kanban · Git
  ├── /api/projects/:id/{board,workitems,runs,checkpoints,sources,terminal,design}
  ├── /api/projects/:id/sources/:srcId/{files,file,raw,abspath,reveal,entry,upload,run,sync}
  ├── /api/projects/:id/github/:sourceId/{status,commit,push,pull,rebase,stash,diff,…}
  ├── /api/board[/stream]          SSE board events
  └── /api/dev-servers             managed dev-server lifecycle

  Memory · RAG · Skills
  ├── /api/facts[/recall,/decay,/stats,/proposals]
  ├── /api/memory[/category,/proposals]
  ├── /api/connectors/{documents,folder,github}
  └── /api/skills[/import,/lint]

  Agents · Store · MCP
  ├── /api/agents…                 CRUD, scan, learnings, MCP start/stop, tests
  ├── /api/store…                  browse, install, publish, sync, admin
  ├── /api/custom-mcp-servers/:id  user-wired MCP servers (OAuth, logs)
  ├── /api/agent-builder/*         wizard: decompose/generate/save/scan/test
  └── /mcp                         Fauna's own MCP endpoint

  Media · Voice · Lessons · Video
  ├── /api/lesson-*                whiteboard lessons + MP4 / HTML export
  ├── /api/video/jobs/:id[/events] storyteller pipeline, SSE per job
  ├── /api/kokoro-tts /-podcast    Kokoro voice synth + 2-host podcasts
  ├── /api/parakeet-model-*        Parakeet STT download / status / delete
  └── /api/transcribe              speech-to-text

  Automation · Sync · Devices
  ├── /api/workflows…              recorded + scheduled (cron / RRULE)
  ├── /api/heartbeat/alerts[/stream]
  ├── /api/tasks…                  background task runner w/ steer / pause
  ├── /api/sync/*                  cross-device sync (login, lock, events)
  ├── /api/tunnel/{start,status,stop}
  ├── /api/mobile/pair             Expo companion handshake
  ├── /api/browser-ext/{install,info,download}
  ├── /api/teams-bot /teams        Fauna Teams bot + bridge
  └── /api/workiq/connect          Microsoft Graph / M365

  Figma · Design
  ├── GET  :3845/mcp               Figma Dev Mode MCP
  ├── WS   :3335                   Figma relay plugin
  ├── /api/figma/{execute,plugin-*,mcp-*,rules}
  └── /api/design/{directions,skills,systems}

  System
  ├── /api/doctor                  built-in diagnostics
  ├── /api/{capture-region,window-arrange,system-context,preview-file}
  ├── /api/credentials             secure secret store
  ├── /api/github/accounts/*       multi-account GitHub
  ├── /api/llm/{config,discover,models,probe,providers}
  ├── /api/enterprise-auth/*       SSO
  └── /api/widget/alerts/settings  always-on-top alert widget
```

---

## Setup

**Prereqs:** Node.js 18+ · Copilot subscription, an API key (OpenAI / Anthropic / Google), or any OpenAI-compatible endpoint.

```bash
git clone https://github.com/howmon/FaunaApp.git
cd FaunaApp
npm install
npm start        # dev
npm run dist     # build
```

**Auth:** Settings → Authentication → paste GitHub PAT or API key.
**Figma:** Figma Desktop → Preferences → Enable Dev Mode MCP Server → toggle 🔷 MCP in toolbar.

**Data layout:** Per-user data lives under `$FAUNA_CONFIG_DIR` (defaults to Electron's `app.getPath('userData')` — `~/Library/Application Support/Fauna` on macOS, `%APPDATA%\Fauna` on Windows). Holds `projects.json`, `conversations/`, `memory/`, `skills/`, `agents/`, `local-llm.json`, and the sync vault.

**Diagnostics:** Help → Run Doctor (or `GET /api/doctor`) checks node / ffmpeg / Whisper / Figma MCP / sandbox / network.

### Custom Endpoints (local & hosted OpenAI-compatible)

Settings → Authentication → **Custom Endpoints**. Hosted presets for NVIDIA NIM / Groq / Together / Fireworks / DeepInfra / Mistral / DeepSeek / OpenRouter. **Refresh** auto-discovers Ollama (11434), LM Studio (1234), llama.cpp (8080), vLLM (8000), Jan (1337), Text-Gen-WebUI (5000). Or paste any `/v1` URL. Per-endpoint tool-call and vision overrides. Config at `$FAUNA_CONFIG_DIR/local-llm.json`.

```bash
brew install ollama && ollama serve &
ollama pull qwen2.5-coder:14b
# Fauna → Settings → Custom Endpoints → Refresh → Use → Save & Enable
```

### Embedding quantization (optional)

Pure-JS TurboQuant scalar quantization for stored embeddings. **Off by default** and fully backward-compatible — existing fp32 vectors keep working, and search auto-detects each vector's format. Enable it to cut embedding storage ~6× (4-bit) / ~12× (2-bit) with effectively unchanged retrieval quality.

```bash
export FAUNA_QUANTIZE_EMBEDDINGS=1   # turn on (default: off)
export FAUNA_QUANTIZE_BITS=4         # 4 (default) or 2
node scripts/quantize-embeddings.cjs # migrate existing vectors in place
```

### Skills

Drop a skill pack into [skills/](skills) or import from disk (Settings → Skills → Import) or a URL. Each skill follows the documented anatomy in [docs/skill-anatomy.md](docs/skill-anatomy.md): `SKILL.md`, optional `tools/`, `prompts/`, `tests/`. Lint with `POST /api/skills/lint` before shipping.

To install the full ECC community skill library (~280 skills, ~60 agents) into your local config:

```sh
npm run skills:import        # first-time install (skips existing)
npm run skills:update        # re-run to pick up upstream ECC changes
```

Skills land in `~/.config/fauna/skills/` and are auto-discovered on the next chat — no restart needed. Only the matching skill's body is loaded per turn; the rest cost zero context tokens.

### Mobile companion

In **Settings → Mobile**, enable Remote Access and scan the pairing QR with the Expo companion ([mobile/](mobile)). The tunnel requires the pairing token on every request and exposes task controls, task streams, and task setup data only—not chat, shell-exec, credential management, or desktop settings. Resetting the pairing token revokes old tokens.

Fauna binds to loopback by default; a LAN QR is shown only when `FAUNA_BIND_HOST` explicitly enables a network listener. **A LAN listener exposes the existing desktop API; use only on a trusted network behind your own access controls.** Do not forward the desktop port to the internet. Prefer the restricted tunnel or Telegram.

Tasks run on the desktop even when the phone disconnects. Mobile task streams reconnect with backoff and refresh authoritative status and reasoning after reconnecting or returning to the foreground; this is snapshot recovery, not event replay. Keep Fauna open and the computer awake. A desktop restart does not automatically resume interrupted tasks.

### Telegram task control

In the desktop app, open **Settings → Mobile → Telegram task control**:

1. Create a Telegram bot with **BotFather**, then paste its bot token. Tokens are stored only in Fauna's encrypted credential vault. For a standalone server without OS-backed encryption, supply `FAUNA_TELEGRAM_BOT_TOKEN` in the server environment instead; do not put it in source control.
2. Enter the numeric Telegram user IDs you authorize. Obtain your ID from a trusted source; the allowlist is required. Only private messages from those users are accepted.
3. Optionally authorize shell and browser actions. Both are off by default. Enabling them grants unattended actions without individual approval. The Telegram browser grant applies to conversations across all projects, including projects with browser access disabled for Kanban; it does not change project permissions. The native browser refuses to interrupt an active desktop reply. Task runs retain their own permission checks. Other configured agent tools remain available; this is not a sandbox.
4. Check **Enable Telegram** and select **Save and apply**. An enabled bridge reconnects when Fauna starts. Setup and permission changes require the local desktop UI.

To use the selected conversation and agent's execution permissions instead of separate Telegram shell/browser switches, enable **Use conversation and agent permissions** on the desktop and save once. This authorizes every listed user to use that profile without repeated access confirmations. Agent shell/browser/Figma grants and file/network restrictions are carried into the chat request; explicit conversation shell/browser/Figma restrictions cannot expand the agent's grants. Agent tools retain their installed file/network restrictions; other configured tools remain available, and shell access is not an OS sandbox. Without an agent, normal desktop chat shell/browser access applies. This mode is off for existing configurations and is never inferred from a Telegram message. Agent changes apply to the next request; saving Telegram settings stops active replies before applying changed grants. OS approvals, sign-in, unattended administration and Telegram file attachments retain their separate requirements. Ordinary reversible implementation choices do not need additional confirmation; ambiguous targets and essential missing information still do.

For broader control, explicitly check **Allow unattended Fauna management** on the desktop and save. This is off by default, including for existing Telegram setups. It authorizes **all listed users** to change Kanban/project settings, add/edit/delete agents and projects, install agent-store packages, manage MCPs and skills, control desktop tasks/runs, and change preferences/development servers **without per-action confirmation**. Only grant this to people you trust to administer the computer. Shell/browser permissions remain separate; starting work with higher resource permissions, importing agent ZIPs or skills, restarting dev servers, or starting stdio MCPs may require those switches. Credentials, sign-in, Telegram allowlists/permissions, and native approval dialogs remain desktop-only.

If connection setup fails, follow the status message: check DNS, network/VPN/firewall access to `api.telegram.org`, or the bot token as indicated. Telegram uses Fauna's runtime-aware network transport, including the desktop app's no-WebAssembly safe mode.

Message your bot:

- Ask naturally: "What's the state of My Project?", then "What's blocked?" or "What should we do next?" Fauna selects the named project, asks you to choose when a name is ambiguous or unknown, and keeps that context for follow-ups.
- Project switching affects **only the bot**, not the desktop UI. Each authorized user has independent histories for general chat and each project; returning to a project restores its conversation, including after Fauna restarts.
- Telegram conversations are stored in Fauna's shared conversation store and pushed to the desktop. Open the `Telegram - <project>` thread to watch live reply text and tool progress. Its send button stays in Stop mode until work finishes, fails, or is cancelled; other conversations remain usable. Reconnecting restores live runs without switching your active desktop chat. Partial live text is transient; accepted replies and tool activity are persisted on completion.
- Requested implementation work uses the shared autonomous execution and verification loop rather than stopping at a plan, unless the conversation explicitly disables autonomous mode. Ordinary replies use high reasoning without forcing autonomous work; tool-free routing/context preparation remains separate. Shell/browser/management grants and desktop-only approvals are unchanged.
- Follow-ups retain tool-observed source and output paths; save-folder choices refine the current task instead of relocating its input. Explicit create-and-attach requests persist through ordinary clarification/continuation turns in that thread, and are cleared on a new topic or successful delivery. Generated speech/podcast files are uploaded as attachments when file delivery is enabled; local `/api/` audio links are not Telegram uploads. Ordinary missing-information questions can be answered in Telegram; OS approvals and sign-in still require the desktop.
- Telegram cannot execute Fauna's interactive GenUI components. Cards are converted to readable text for the bot, while the original reply is kept in the desktop thread for full rendering. Unsupported or malformed cards show an explicit desktop-view notice rather than raw JSON.
- Live news, real movie playlists, and explicit web-research requests require Telegram browser access and a successful readable HTTP page extraction. Replies must cite observed source URLs; navigation/screenshot activity alone and sample/invented links do not count. CNN requests require reading CNN itself. Fauna retries an ungrounded draft once, then reports a blocker instead of adding it to the conversation or sending it to Telegram. The current date/time is supplied to the model, which must check publication/release dates. This evidence guard is not a guarantee that every factual claim is correct; review the cited sources.
- Status answers receive a fresh Fauna project/board snapshot and your related Telegram task summaries; natural project-list questions receive the current project catalog even without management permission. Tool-free project routing treats earlier implementation discussion as data, not work requiring browser verification. Actual UI implementation still requires verification, and Telegram explains known browser/permission blockers without exposing provider details. Git, build, and test claims still require tool evidence; review AI results before relying on them.
- `/projects` lists projects; `/project <name>` explicitly selects one. A numbered clarification reply selects a project and resumes the original question.
- `/reset` starts a fresh thread in the current project. Previous conversations remain in Fauna's conversation storage; this is not deletion.
- `/chats` lists your saved project and quick-chat threads; reply with a number or use `/resume <title or ID>` to reopen one. You can also say "Back to the Travel notes quick chat" or "Continue Alpha's Design conversation". Multiple threads in the same project or Quick chats keep separate histories and agents; ambiguous names prompt a choice, and follow-ups use the chosen thread without switching your active desktop chat. The per-user catalog and active thread persist across restarts. Existing remembered project/quick-chat pointers migrate into the catalog; older threads whose pointers were already lost remain on the desktop and are not adopted from other users' histories.
- Project, conversation and file choices have tappable Telegram inline buttons, eight per page, with Previous, Next and Cancel choice controls. Typing a name/number still works. Ordinary agent decisions raised with `fauna_ask_user_decision` also get buttons; sign-in and desktop permission prompts do not. Buttons are bound to your private user and current pending choice, persist across restarts, and cannot be replayed after selection or a topic change. A new task abandons an unrelated pending question rather than sending its old file or carrying its project question forward.
- Long replies send a brief progress update every minute. Routing/context preparation is bounded to 45 seconds; an entire conversational reply is bounded to five minutes. A timed-out reply is stopped and its queued follow-ups are cancelled to avoid a chain of repeated timeouts; completed desktop actions are not rolled back. Check Fauna before retrying, use `/reset` for a fresh conversation, or `/new <task>` for tracked autonomous work.
- Telegram replies no longer discard everything before the last 30 messages. Longer conversations receive incremental, per-thread context notes covering earlier goals, choices, exclusions, paths and unfinished work alongside recent messages. Full transcripts remain stored; summaries are historical AI notes, not fresh evidence or permission changes. Context-note failures are surfaced rather than silently forgetting history. Telegram calls are isolated from unrelated desktop chat/task context; live-research, file-delivery and execution permission checks still apply.
- Say "Enable Coworker in this chat and check unread mail" to select an **installed** chat agent; its name and instructions are passed to the AI and saved for follow-ups in that conversation. Say "Disable this chat agent" to clear it. This does not change project/Kanban defaults or activate agents in other chats. An agent is not an email connection: mailbox access still requires a configured, authenticated integration; missing agents and desktop-only sign-in are reported rather than replaced with a guessed CLI.
- Enable **Allow requested file attachments** in desktop Settings > Mobile to send individual files from this computer, independently of shell/management grants. Use `/send /absolute/path/report.pdf`, "Send me /absolute/path/report.pdf", or "Send the document you just finished". You can also say "Send the Zenith Abey picture in my download folder": the bot matches filename words only in that explicitly named folder, without shell access or recursive searches. Multiple matches require your choice; missing matches require a more exact name/path. The grant does not enable searching file contents or the whole computer. For "Create a report and send it here", the reply must identify the actual output path before delivery. Natural requests can select only paths supplied by you, recorded in that conversation, or matched in your requested folder. Attachments go only to your authorized private Telegram chat, are limited to 20 MB, and cannot include credential files, protected configuration, directories or devices. Uploads are not retried automatically: an uncertain response may mean the file already arrived. `/stop` cancels pending replies/uploads, though an attachment may already have reached Telegram. Do not request sensitive files.
- Create conversations naturally: "Create a new quick chat for a Nollywood playlist", "Start another conversation in this project called Planning", or "Create a conversation in EducatorPool". Quick chats have no project; project chats use an existing project or ask you to choose. Fauna creates a separate thread, continues the request there, and keeps it selected for follow-ups. Earlier threads remain in the desktop, and your active desktop chat does not change. This basic conversation control does not require unattended management permission.
- With unattended management enabled, say "Change this project's Kanban agent to coder", "Add a review card", "Create a testing agent", "Install an agent from the store", or "Add this HTTP MCP". Fauna discovers its management actions and calls the same validated desktop APIs; agent creation/import is checked by reading the installed agent back. Existing validation, resource permissions, and Kanban workflow rules still apply. A failed API call is not reported as a completed change.
- `/new <description>` starts an AI task in Fauna's desktop task runner, inheriting your currently selected project.
- Tasks created, run, or resumed through natural `fauna_manage` commands are also tracked for completion/failure/pause messages. Tracking does not take ownership from another Telegram user; check the tool result's `telegramNotification` flag. Ordinary conversational work returns its reply when finished; it does not imply an untracked background job.
- `/status` lists your five most recent Telegram tasks; `/status <task-id>` inspects one.
- `/steer <task-id> <message>` queues guidance for your running task.
- Say "stop" or use `/stop` to cancel your reply, queued conversation messages, and your running Telegram task. `/stop <task-id>` targets one owned task. Desktop actions may already have run; check Fauna before retrying.
- `/help` shows commands and limitations.

Messages are processed in order per user, while different users and stop/status controls remain independent. `/new` is limited to one running task per user (five total); management commands use the desktop task-runner rules. Task commands and conversation task summaries are restricted to that user's Telegram tasks; **unattended management additionally permits administrative access to other desktop tasks and runs**. Management authorization is request-scoped, issued internally only for authorized Telegram messages, and revoked when the reply ends or is stopped; request-body flags cannot grant it. API results redact credential/environment fields. Other configured tools are not a sandbox: only authorize people you trust with the computer. Completion, failure, and pause notifications include bounded AI output; completion still notifies after a pause, and later runs can notify again. Review full results on the desktop. Conversations, project context, and notifications pass through Telegram—do not send credentials or sensitive data. Desktop-only permission dialogs require desktop input.

The bridge uses outbound long polling, not an inbound port. Poll offsets and ownership persist locally. Updates are checkpointed **before** execution to prevent duplicate tasks: a crash between checkpoint and execution can drop a command, so check `/status` before resending. Notification delivery is best effort with bounded retries; a crash or network uncertainty can repeat a notification. Disabling the bridge stops remote messages, **not** tasks already running. Stop tasks first or use Fauna's desktop task board. The computer must remain awake with Fauna running.

Use **Disable Telegram** in Settings > Mobile to stop this instance and save `enabled:false` immediately, without applying unsaved token/permission edits. The saved credential, allowlist, grants and conversations are kept for later reuse. This does not revoke the bot token, disable other computers, or stop desktop tasks.

Use one active Fauna instance per bot token. Telegram long polling cannot safely share a bot between independent consumers: requests can conflict and local offsets, task ownership and conversation histories are not synchronized. On Telegram's polling-conflict response (409), Fauna stops this instance's polling and in-flight conversations, retains an actionable status error, and does not retry in a loop. Disable the other instance (or its webhook) before selecting **Save and apply** to restart here. Startup/restart can attempt connection again; conflict handling is not distributed leader election or an exactly-once guarantee. For simultaneous independent use, create a separate bot/token for each instance. A shared bot for multiple computers needs one central Telegram gateway that owns polling/webhooks and explicitly routes messages to a selected Fauna instance; this gateway is not currently implemented.

### Browser extension

In the desktop app, go to **Settings → Browser use → Download Extension** and choose a permanent location. In Chrome or Edge, open **Extensions**, enable **Developer mode**, select **Load unpacked**, and choose the saved `fauna-browser-extension` folder. No extraction is needed. The extension ([browser-extension/](browser-extension)) ships a Chrome sidepanel, popup, background worker, and content script that bridges to Fauna over the local port.

When Fauna works on a page, a translucent emerald outline follows the target tab. It leaves the page interactive, stays still with reduced motion, and clears after five seconds of inactivity. Browser-protected pages may not show it. Reload the extension after updating its files.

### Cloud sync

Settings → Sync → Sign in. Choose a vault passphrase; projects, conversations, memory, and checkpoints replicate across devices. Lock/unlock per session, exclude specific projects, monitor live events at `/api/sync/events`.

### Microsoft Teams bot

The standalone Teams app lives in [fauna-bot/](fauna-bot) — manifest, PHP gateway, and Node server. For the in-app bridge (DM your running Fauna from Teams): Settings → Teams → paste bot token, then `POST /api/teams-bot/start`.

### Standalone updates / FaunaMCP

Help → Check for Fauna Updates uses the channel selected in Settings → About:

- **Stable (default):** downloads a published release installer, verifies its available SHA-256 digest, macOS bundle signature, bundle identifier and expected publisher signing team. Recipients do not need Node.js, signing certificates or notarization credentials. `updateSigningTeamId` and `updateBundleId` in package.json pin the publisher and bundle identity, including when switching back from a locally signed Beta build. These fields survive packaging; forks must configure their own publisher team and bundle identifier.
- **Beta (opt-in):** downloads main and builds locally with Node.js/npm. macOS builds use the current machine architecture and ad-hoc signing, explicitly disable certificate discovery and notarization, and verify the built bundle before replacement. No `fauna-notarize` keychain profile is required. These builds are not publisher-notarized; macOS may require user approval. The updater does not strip quarantine attributes. Bundle replacement preserves a backup for rollback, reopens the previous app if copying fails, and records the installed commit only after a successful copy. Installer diagnostics are saved beside the replacement script in `<userData>/self-update/install-mac.sh.log` (or `install-stable-mac.sh.log` for Stable).

An older installed updater does not gain this behavior merely by downloading new source: install a build containing the updated updater once if the existing Beta update still attempts publisher notarization. Stable updates become available only after a newer compatible release installer is published; pushing main alone does not publish an installer.

Desktop windows stay hidden until their first paint or successful page load; a timer does not force an unpainted window onscreen. A failed initial localhost network navigation retries once through `127.0.0.1`, preserving restored conversation/project parameters and matching the server's IPv4 loopback listener. Security failures are not retried. Persistent main-frame load failures show a native error dialog. Window creation, navigation attempts, slow loads and display timing are recorded in `~/.config/fauna/runtime-diagnostics.jsonl` to distinguish a renderer-launch delay from a slow local page.

For shared browser/Figma MCP across apps, install [howmon/faunaMCP](https://github.com/howmon/faunaMCP) — Fauna auto-detects `http://localhost:3341/mcp` and `ws://localhost:3335`.

### CLI (no Electron)

```bash
npm install -g @eichho/fauna
fauna                          # REPL
fauna --server                 # server only
fauna -q "summarize this repo" # one-shot
echo "explain this" | fauna    # pipe mode
```

Slash commands: `/store`, `/store install <slug>`, `/projects`, `/board`, `/skills`, `/mcps`, `/sync`, `/compact`.

---

## Roadmap

- [x] Local model support (Ollama, llama.cpp, LM Studio, vLLM, …, any OpenAI `/v1`)
- [x] Workflow recorder + cron / RRULE scheduling
- [x] Voice input/output (wake-word, dictation, voice chat, TTS)
- [x] Whiteboard lessons with MP4 + HTML export
- [x] Mobile companion app (Expo, in `/mobile`) with pairing
- [x] Plugin system beyond agents — skills, custom MCP servers, custom endpoints
- [x] Cross-device cloud sync (encrypted vault, live events)
- [x] Kanban autopilot with native + widget alerts
- [x] Project Git UI (commit / push / pull / rebase / stash)
- [ ] Linux builds (AppImage / Snap)
- [x] Agent analytics — durable run traces, usage totals, status, and OTLP export
- [x] Conversation branching — **Branch conversation** waits for pending saves, then opens an independent copy through the latest saved message in the same project.
- [ ] MCP server marketplace

---

## License

MIT — [Solomon Abey](https://github.com/howmon)
