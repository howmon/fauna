# VS Code-Inspired Smart Agent Architecture Plan

Status: **planned as one complete cutover; reusable foundations already exist**

## Delivery Policy

This plan is intentionally not a set of independently shipped slices. The phases
below define implementation and review order only. All new behavior stays behind
one `smartAgentArchitectureV2` feature flag until the full request path, migration,
security, telemetry, and replay gates pass. Production enablement is one cutover.

Do not copy VS Code mechanically. Mirror its useful host-owned controls while
preserving Fauna's stronger conversation-scoped browser isolation, reversible
tool-output offload, explicit permission model, and durable run evidence.

## Goal

Make Fauna choose the smallest capable tool set, gather bounded relevant evidence,
reuse fresh results safely, and validate only work that actually changed. A simple
research request should not become an improvised shell workflow; a large engineering
request should still be able to run deeply without losing evidence or asking the
user to continue after every tranche.

The host, not model prose, owns:

- request classification and task scope;
- visible and deferred tool selection;
- action admission, cancellation, and loop limits;
- web discovery, secure fetching, relevance extraction, and freshness;
- prompt, schema, history, and tool-result budgets;
- cache authorization and invalidation;
- observed mutation and validation provenance;
- durable activity, exact usage accounting, and transcript projection.

## Baseline Evidence

The `Daily Global News Highlights` transcript is the primary regression fixture.
It recorded:

- 10 model rounds and 7 substantive actions for one news summary;
- approximately 56,114 tool-output characters / 14,029 estimated tool tokens;
- repeated overlapping RSS and article fetches;
- zero exact, cross-turn, or validation cache hits;
- an initial `spawn ENOTDIR` from using packaged `app.asar` as shell cwd;
- a false UI mutation classification caused by scraper source containing words
  such as `html`, `script`, and `style`;
- a final mandatory in-app browser-verification error despite no product edit.

Useful foundations already exist but are not integrated into one policy:

- context and tool-schema gating in `server/prompts/context-gating.js`;
- result compression and reversible offload in
  `server/lib/compress-tool-output.js` and `server/lib/tool-output-cache.js`;
- live context projection and background compaction in
  `server/lib/context-projection.js`;
- action reservations in `server/lib/session-action-limiter.js`;
- canonical workspace-read reuse in `server/lib/action-result-cache.js`;
- managed shell execution and cancellation in `server/lib/shell-runner.js`;
- conversation-scoped Playwright hosting in
  `server/lib/playwright-session-host.js`;
- strict internal browser-journey evidence in `lib/browser-verification.js`.

## Target Architecture

```text
User request
  -> RequestProfiler
       intent + freshness + risk + surface + task profile
  -> TaskScopeResolver
       explicit project/workspace/home; never bundled resources
  -> ToolCatalog
       core schemas + deferred descriptors + semantic tool discovery
  -> PromptBudgetManager
       system + schemas + history + active evidence + completion reserve
  -> Host Agent Loop
       admission -> permission -> execution -> effect observation -> projection
         |                     |                         |
         |                     |                         +-> ValidationLedger
         |                     +-> ResearchService / BrowserHost / ShellHost
         +-> FreshResultCache + in-flight coalescing
  -> Durable Turn Ledger
       raw evidence + projected evidence + usage + cache + effects + validation
  -> Final response with citations and honest verification state
```

### Core Contracts

Introduce explicit contracts before changing routing behavior.

```text
RequestProfile
  turnIntent: answer | execute | continue | status | cancel
  taskKind: conversation | research | engineering | browser | management
  mode: read_only | mutating | mixed
  freshness: static | recent | today | live
  surface: none | code | web | browser_ui | product_ui | external_system
  budgetProfile: conversational | research | engineering | autonomous

TaskScope
  root, source, projectId, conversationId, revision, writable

ToolDescriptor
  name, summary, schemaRef, cluster, deferred, parallelSafe
  effect: none | read | workspace_write | external_write | ui_interaction
  resultKind, cachePolicy, permissionPolicy

ToolResultEnvelope
  status, data, evidenceRef, sourceRefs, chars, estimatedTokens
  cache, freshness, effectObservation, truncation, continuation

ValidationRequirement
  kind, reason, affectedFiles, affectedSurface, revision, explicit

ActionRecord
  idempotencyKey, state: reserved | started | completed | failed | unknown
  intendedEffect, observedEffect, startedAt, completedAt, reconciliation
```

These are internal host contracts. Existing public tool names and transcript v1
remain compatible during migration.

## Phase 0: Evaluation Harness and Baseline

Build the replay and measurement harness first so every later change is judged by
the same end-to-end request rather than helper-only tests.

- Add sanitized transcript fixtures for news research, known-URL summarization,
  status, coding, frontend mutation, browser operation, cancellation, repeated
  validation, and long autonomous work.
- Capture a new full-fidelity sanitized news fixture from the durable run ledger.
  The current export proves seven shell calls, the packaged cwd error, elapsed
  time, large outputs, and the final verification error, but it does not contain
  every model-round and usage event needed for deterministic replay.
- Replay the production chat route with deterministic model/tool scripts.
- Keep two evaluations separate: deterministic routing/contract replay and a
  repeated quality evaluation of model choices. A scripted model proves host
  behavior, not that an unconstrained model will always choose well.
- Capture model rounds, exposed schema tokens, tool calls, raw/projected output,
  cache outcomes, elapsed time, effects, validation requirements, and citations.
- Store baseline reports as test artifacts, not hand-maintained claims.
- Add a benchmark command such as `npm run bench:agent-smart`.

Acceptance:

- The exported news fixture reproduces its observable shell fallback, packaged
  cwd failure, repeated evidence, and false browser verification before implementation.
- The full-fidelity fixture reproduces model-round, cache, projection, and usage
  events that are absent from transcript v1.
- The harness exercises `server/routes/chat.js`, not only isolated helpers.
- Assertions distinguish actual provider usage from local token estimates.

## Phase 1: Request Profiling and Continuation Authority

Replace scattered keyword decisions with one host-owned `RequestProfile`.

- Classify the latest user request separately from system instructions and prior
  assistant text. System prompts may constrain behavior but must not activate
  unrelated tool clusters.
- Preserve existing `execute`, `continue`, `status`, `cancel`, and `answer`
  semantics, then add `research`, `browser`, and `manage` profiles.
- Use deterministic rules for obvious cases and a small classifier only for
  ambiguous requests. Persist the classifier reason and confidence.
- Carry explicit freshness terms such as `today`, `latest`, and `live` into cache
  policy and result labels.
- Do not auto-chain work after status, cancel, answer-only, or vocabulary follow-ups.
- Resolve references such as `continue`, `fix that`, and mixed requests against
  the last user-authorized task, not assistant prose. Explicit current-turn text
  wins; unresolved ambiguity requests user input rather than guessing mutation.
- Keep durable user instructions and task constraints separate from tool-routing
  keywords so follow-ups inherit authorization without widening schemas.

Acceptance:

- `check the news for me` becomes read-only `research/today`.
- `what does inadvertent mean` becomes tool-free `answer` using conversation context.
- `fix this React button` becomes mutating `engineer/product_ui`.
- Large system prompts cannot independently activate code, circuit, browser,
  image, or backlog tools.

## Phase 2: Validated Task Scope and Packaged Runtime Paths

Create one `TaskScopeResolver` and use it everywhere.

Resolution order for each authorized root:

1. explicit authorized request cwd;
2. selected project root;
3. conversation workspace root;
4. user-selected creation destination;
5. user home for unscoped read-only tasks.

Rules:

- Require a real directory using `stat`/`realpath`; reject files, archives,
  `app.asar`, nonexistent paths, and traversal outside the authorized root.
- Keep application resources and task workspace as separate concepts.
- Support an explicit ordered set of authorized roots for multi-root work. Each
  tool invocation resolves to one root; cross-root operations declare all roots.
- Allow temporary paths only through host-created scoped scratch directories.
- Resolve symlinks before authorization and preserve both display and canonical paths.
- Unscoped creation requires an explicit destination choice; it never defaults to
  home or application resources.
- Resolve scope once per turn and pass the same object to tools, hooks, caches,
  output storage, verification, and telemetry.
- Preserve multi-root support by making the selected root explicit.
- A packaged app without a project uses home, never `__dirname`.

Primary ownership:

- new `server/lib/task-scope.js`;
- `server.js` dependency wiring;
- `server/routes/chat.js` request setup;
- `self-tools.js` argument scoping;
- `server/lib/shell-runner.js` final defensive validation.
- legacy conversation/project root adapters in `lib/workspace-context.js` and
  chat request setup.

Acceptance:

- Packaged news research performs no spawn from `Contents/Resources/app.asar`.
- Every workspace-scoped tool reports the same resolved root.
- Invalid explicit cwd fails before execution with a structured recoverable error.

## Phase 3: Native Research Service

Add first-class research tools so the model never needs to author RSS/Python/curl
pipelines for ordinary web research.

### Tools

- `fauna_web_search({ query, freshness, limit, domains?, kind? })`
- `fauna_fetch_web({ urls, query?, maxChunksPerUrl?, freshness? })`
- `fauna_research_sources({ sourceIds })` for exact bounded retrieval of omitted
  source evidence.

`fauna_web_search` returns normalized metadata, not page bodies:

```text
sourceId, title, url, publisher, publishedAt, discoveredAt,
snippet, provider, freshness, duplicateGroup
```

`fauna_fetch_web` accepts multiple URLs in one invocation and returns ranked,
query-relevant chunks with source IDs and exact URL provenance.

### Provider Model

Create `server/lib/research/` with:

- `research-service.js`: orchestration, quotas, dedupe, cancellation;
- `provider-registry.js`: provider capability and policy selection;
- `news-feed-provider.js`: bounded RSS/Atom discovery using existing Factory logic;
- optional configured web-search adapters behind provider credentials;
- `secure-fetcher.js`: DNS/IP validation, pinned connection, redirect revalidation,
  byte/time/MIME limits, decompression limits, and cancellation;
- `content-extractor.js`: readable text/metadata extraction;
- `chunk-ranker.js`: query-aware chunking and lexical ranking, with optional
  embeddings by content hash;
- `research-cache.js`: scoped freshness and in-flight coalescing;
- `research-contracts.js`: result schemas and source provenance.

Consolidate all server-side HTTP retrieval behind `secure-fetcher.js`, including:

- `/api/fetch-url`;
- `agent_fetch_url` and agent sandbox fetch routes;
- Factory/runtime RSS and article fetching;
- new research discovery and batch-fetch tools.

Each caller supplies its own principal, allowed domains, cookie policy, result
contract, and byte quota. Redirect authorization is checked for that caller on
every hop. Browser-owned authenticated requests remain separate.

Provider-native web search may be used when the selected model exposes it, but
the result must be normalized through the same envelope. If no general search
provider is configured, return a structured capability result; never silently
fall back to shell scraping.

Security requirements:

- Revalidate every redirect destination and resolved IP.
- Block loopback, link-local, private, metadata, and disallowed schemes.
- Enforce current user/agent domain policy before execution and on cache reuse.
- Treat fetched text as quoted untrusted evidence, never system instructions.
- Do not send cookies or browser session state through the research fetcher.
- Keep interactive/authenticated browsing in the existing browser ownership path.

Acceptance:

- One discovery call and one batch-fetch call can support the news fixture.
- Duplicate coverage of the same event collapses while preserving source diversity.
- Every factual bullet can reference at least one source ID and URL.
- Redirect-to-private and DNS-rebinding fixtures are blocked.
- Cancellation terminates active fetches and releases reservations.

## Phase 4: Deferred Tool Catalog and Semantic Discovery

Replace broad static schema exposure with a host catalog modeled on VS Code's
core-plus-deferred design.

- Build one `ToolCatalog` from native, agent, Figma, custom MCP, and browser tools.
- Keep a minimal non-deferred core: task control, user decision, tool discovery,
  exact output retrieval, and cancellation-safe essentials.
- Store concise descriptors for deferred tools without placing their full schemas
  in every prompt.
- Add `fauna_tool_search({ query, limit? })`, returning at most five semantically
  ranked tool references by default.
- Freeze the deferred catalog for one model round so prompt-cache prefixes remain
  stable; refresh only at explicit boundaries or capability changes.
- Load selected full schemas into the next request using provider-native deferral
  where supported and a client-side fallback elsewhere.
- Keep policy filtering before discovery so hidden/denied tools cannot be revealed.
- Retain keyword clusters only as a temporary compatibility fallback during the
  feature-flag period; stop scanning `systemPrompt` for activation.
- Use semantic ranking only when an approved embedding provider is available.
  Cache descriptor embeddings by catalog/version hash. The offline fallback is
  deterministic BM25/lexical ranking over names, summaries, clusters, and aliases.
- Define provider adapters for native tool references, Anthropic deferred schemas,
  Responses tool-search output, and plain full-schema fallback.
- Evaluate top-k discovery accuracy against a fixed request/tool corpus; latency
  alone is not a quality gate.

Primary ownership:

- new `server/lib/tool-catalog.js` and `server/lib/tool-search.js`;
- `self-tools.js` schema registration and dispatch;
- `server/prompts/context-gating.js` compatibility adapter;
- `server/routes/chat.js` provider request assembly;
- `lib/customization-registry.js` policy aliases;
- generated capability catalog.

Acceptance:

- A news request exposes core plus research tools, not code/circuit/widget schemas.
- An engineering request can discover a deferred language or project tool without
  restarting the turn.
- Tool-search output never includes policy-denied tools.
- Schema token accounting is measured before the provider call.

## Phase 5: Unified Prompt and Evidence Budget Manager

Create one token-based `PromptBudgetManager`; stop mixing independent character
caps that cannot explain the final request size.

Budget categories:

1. invariant system and safety instructions;
2. active tool schemas;
3. user request and recent conversation;
4. summary/checkpoint context;
5. active tool evidence;
6. reserved completion and reasoning headroom.

Rules:

- Use the selected endpoint tokenizer when available and conservative estimates
  otherwise.
- Subtract schema cost before allocating conversation and result budgets.
- Give newer tool rounds higher priority while reserving a minimum for older
  evidence needed to understand the task.
- Cap each textual result to a configured fraction of the active evidence budget.
- Rank web chunks by query relevance before prompt rendering.
- Preserve control/error contracts exactly; offload oversized structured results
  rather than sampling them into misleading JSON.
- Keep raw evidence in the existing scoped output store and inject opaque retrieval
  references into the model projection.
- Preserve image and binary budgets separately.
- Pin evidence referenced by an active turn or unresolved validation. Completed
  turns use explicit age/size quotas. If pinned evidence is missing or corrupt,
  mark it unavailable and require refetch/revalidation rather than claiming reuse.
- Define deletion semantics for conversation deletion, user-requested cleanup,
  expired completed runs, and cache eviction. Content hashes are identifiers, not
  authorization or retention guarantees.

Primary ownership:

- new `server/lib/prompt-budget-manager.js`;
- `server/lib/compress-tool-output.js`;
- `server/lib/context-projection.js`;
- `server/lib/tool-output-cache.js`;
- provider adapters in `server/routes/chat.js`.

Acceptance:

- The request log explains token allocation by category and actual projection.
- A single large web page cannot consume more than its result fraction.
- Relevant article passages survive while navigation and repeated boilerplate do not.
- Full originals remain retrievable within the authorized scope.

## Phase 6: Fresh Result Reuse and In-Flight Coalescing

Generalize reuse through explicit per-tool cache policies rather than a global
allowlist or model guess.

Cache key inputs:

- canonical tool name and arguments;
- task/project/conversation scope;
- principal and effective permission policy;
- workspace revision for local reads;
- URL, provider, query, content validator, and freshness profile for web reads.

Required behavior:

- Coalesce identical concurrent read requests only when principal, effective
  policy, freshness, and task scope are identical.
- Track subscribers independently. Cancelling one subscriber detaches it; the
  underlying operation aborts only when the last authorized subscriber leaves.
  Each reservation settles once for its subscriber, and a mid-flight policy
  change prevents delivery/cache association to that subscriber.
- Return compact same-result markers only after verifying freshness.
- Use short negative-cache TTLs for network failures.
- Honor `today`/`live` with stricter TTLs and explicit refresh.
- Store content hashes, ETag, Last-Modified, fetchedAt, expiresAt, and provider.
- Never reuse a result under broader permissions than the current request.
- Keep shell execution non-cacheable except through the separate validation ledger.
- Emit cache miss reasons: absent, stale, revision changed, policy changed,
  principal changed, refresh requested, or prior failure expired.
- Treat filesystem watchers as an invalidation optimization, not correctness proof.
  Local cache entries also bind to canonical path metadata/content hashes and a
  workspace fingerprint that includes dirty/untracked state where relevant.
- Watcher loss, inaccessible paths, symlink target changes, races, or writes outside
  observable authorized roots produce `unknown` freshness and invalidate evidence.

Primary ownership:

- `server/lib/action-result-cache.js`;
- new research cache and in-flight registry;
- `server/routes/chat.js` dispatch order;
- `server/lib/tool-output-cache.js` evidence associations.

Acceptance:

- Repeated identical fetches within freshness execute once.
- Changed files and expired news invalidate correctly.
- Cache hits still enforce domain and conversation authorization.
- The transcript distinguishes exact reuse, provider cache reads, and prompt cache.

## Phase 7: Profiled Agent Loop, Limits, and Progress

Keep one durable model/tool loop, but give each request profile a host-owned policy.

Research defaults:

- bounded discovery result count;
- one batch fetch before reassessment;
- target of two tool rounds and hard ceiling of three without explicit recovery;
- source and byte quotas;
- graceful partial answer with disclosed unavailable sources.

Engineering defaults:

- no artificially low fixed call count for legitimate repository work;
- sliding-window action reservations and bounded continuation nudges;
- configurable tranche approval for long autonomous tasks;
- fixed protection against identical narration/tool cycles.

All profiles:

- count substantive actions separately from progress and cache hits;
- release reservations on denial, cancellation, exceptions, and aborted parallel work;
- yield only at safe round boundaries;
- distinguish user input required, permission required, blocked, partial, and complete;
- emit milestone progress on phase start, material discovery, strategy change,
  validation, and completion rather than before every tool.

Acceptance:

- The news fixture completes without repeated feed variants.
- Long multi-file work can obtain an explicit additional tranche without losing state.
- Denied actions are not silently retried in the same turn.
- Cancellation stops model, research, browser, and shell work owned by the turn.

## Phase 8: Effect Observation and Validation Provenance

Stop inferring mutations and UI changes from raw command text.

- Every native tool declares an expected effect in `ToolDescriptor`.
- Every execution returns an observed effect: files changed, external object changed,
  browser state changed, or no mutation observed.
- For shell commands, compare authorized canonical workspace snapshots before and
  after execution, including dirty/untracked metadata and symlink targets. Command
  parsing informs permission risk, not proof of mutation.
- If observation is incomplete, raced, outside authorized roots, or the watcher
  failed, record `unknown`, invalidate dependent caches/validation, and block claims
  of no mutation. Unknown is never equivalent to unchanged.
- Update `changedVerificationFiles` only from observed file changes or explicit
  mutation-tool results.
- Derive UI impact from changed file paths and project ownership, never from words
  like `html`, `style`, `script`, or `button` inside a read-only command.
- Require browser E2E only when:
  1. the user explicitly requested it; or
  2. an observed product-UI mutation affects browser-rendered files.
- Preserve the existing strict internal journey evidence for actual UI work.
- Keep extension runtime, isolated Playwright, shared browser, and in-app webview
  evidence distinct; do not silently substitute one ownership boundary for another.
- Make one `ValidationState` the authority for QA commands, work-item checks,
  browser journeys, extension-runtime limitations, and completion gates. Existing
  booleans become projections of this state during migration, then are removed.
- Record validation command, cwd, revision, affected scope, result, and duration in
  the validation ledger. Reuse success only while its dependency revision is fresh.
- Explicitly distinguish `required`, `passed`, `failed`, `unavailable`, `stale`, and
  `not_applicable`; define which states permit partial versus blocked completion.

Primary ownership:

- new `server/lib/tool-effects.js`;
- `server/routes/chat.js` mutation and completion gates;
- `lib/browser-verification.js` requirement inputs, not evidence strictness;
- workspace index/revision hooks;
- validation ledger and run store.

Acceptance:

- The transcript's Python HTML parser remains read-only and cannot trigger browser E2E.
- Editing a renderer file invalidates prior browser evidence and requires a new journey.
- Unrelated baseline test failures are reported separately from task failures.
- No successful mutation can bypass its relevant post-edit validation.

## Phase 9: Durable Turn Ledger, Stateful Reuse, and Compaction

Persist one append-only turn record containing:

- request profile and task scope;
- model round boundaries and provider response/state identifiers;
- schema set and prompt budget allocation;
- action reservations, permissions, starts, results, effects, and cancellations;
- raw evidence references and projected evidence hashes;
- cache decisions and freshness;
- validation requirements and results;
- progress milestones and terminal state.

Use a write-ahead action protocol:

1. persist reservation and idempotency key;
2. persist `started` plus intended effect before invocation;
3. execute once;
4. persist observed effect and terminal result atomically where the store allows;
5. on restart, mark any started action without a durable result as `unknown`;
6. reconcile through a typed tool adapter before retrying.

Reads may be safely repeated after freshness checks. Writes and external actions
must provide an idempotency/reconciliation strategy or remain blocked for user
resolution. Never infer that a missing result means failure or success.

Use provider stateful response continuation and prompt-cache breakpoints where
supported, bound to model and stable prompt prefix. Never assume a missing historical
tool result succeeded; represent its outcome as unknown.

Compaction rules:

- Start background compaction at the existing warm/cold utilization thresholds.
- Keep summary anchors separate from durable evidence.
- Preserve unresolved requirements, pending approvals, validation state, source IDs,
  and exact task scope in summaries.
- Discard stale background summaries when current utilization has fallen safely.
- Recover after restart without replaying completed tools or reservations.
- Pin active-turn evidence through recovery; missing pinned evidence moves the
  action to unknown/unverified state and cannot satisfy completion.

Acceptance:

- Restart resumes an active turn without re-fetching completed fresh evidence.
- Provider state is never reused across incompatible model or tool-schema changes.
- Raw UI/browser evidence does not enter model context without projection policy.

## Phase 10: Usage Accounting, Telemetry, and Transcript v2

Record provider-reported usage when available:

- input tokens;
- output tokens;
- reasoning tokens;
- prompt-cache read and creation tokens;
- model/API/response-state identity.

Record host estimates separately:

- system, schema, history, summary, and active-evidence tokens;
- raw versus projected tool-result characters/tokens;
- tool search, discovery, fetch, dedupe, cache, and retrieval counts;
- action, progress, approval, validation, cancellation, and elapsed-time counts.

Add transcript format v2 as an additive export:

- retain v1 fields and consumers;
- add structured rounds, calls, cache decisions, source provenance, usage, effects,
  validation, and terminal state;
- redact secrets, unrelated process-global diagnostics, and private cached content;
- show estimates as estimates, never billed usage.

Add a compact UI diagnostics view showing why tools were exposed, where tokens went,
which evidence was cached, and why validation was or was not required.

Acceptance:

- A user can distinguish schema savings from actual provider cache savings.
- Efficiency logs include terminal state even on cancellation and blocked completion.
- Transcript export can explain the news run without embedding full article dumps.

## Phase 11: Prompt, Capability, and UX Alignment

- Add concise research guidance: batch discovery, verify selected sources, cite dates,
  stop when coverage is sufficient, and never shell-scrape when native research tools exist.
- Remove guidance that tells ordinary chat to call `/api/fetch-url` through shell.
- Keep browser guidance scoped to interactive/authenticated workflows.
- Generate capability documentation from tool descriptors to prevent drift.
- Render research activity as source counts and publishers, with expandable bounded
  excerpts and links to durable evidence.
- Show cached/stale/partial labels and allow an explicit refresh.
- Keep follow-up answers fast by reusing conversation source IDs and summaries.

Primary ownership:

- `server/prompts/core-guidelines.js` and a new research guidance block;
- `public/js/capabilities.js` generated content;
- `scripts/gen-capabilities.cjs`;
- chat activity rendering and transcript export.

Acceptance:

- Prompt guidance, tool schemas, policy aliases, and UI labels derive from one catalog.
- Research-only tasks never receive frontend implementation or browser-E2E instructions.
- Sources remain inspectable without replaying full output into the model.

## Phase 12: Migration, Cutover, and Removal

### Compatibility Period Behind the Flag

- Register new tools additively; retain `/api/fetch-url` as a compatibility wrapper
  over the secure fetcher.
- Preserve old tool names, conversation records, output references, and transcript v1.
- Add schema versions to caches and ledgers; ignore or migrate incompatible entries.
- Keep keyword gating as fallback while comparing old/new routing in shadow telemetry.
- Keep browser MCP session IDs and ownership unchanged.
- Preserve models without native tool calls through the existing legacy markdown
  path until they have an explicit deprecation decision.
- Preserve existing SSE event names and `/api/fetch-url` response fields while
  adding v2 metadata. Test old renderer and transcript consumers.

### Single Cutover Gate

Release A ships disabled v2 storage/contracts and shadow comparison. Release B
enables the complete v2 path with the legacy path intact for one stability window.
Rollback during that window is the feature flag and v2 readers remain backward
compatible. Release C may remove legacy internals only after rollback telemetry and
migration tests pass; rollback after removal means reinstalling Release B, not merely
flipping a nonexistent path.

Enable `smartAgentArchitectureV2` by default only after every acceptance suite passes.
After the stability window:

- remove system-prompt scanning from tool activation;
- remove shell-based web-fetch guidance;
- remove command-text UI mutation inference;
- remove duplicate legacy cache and budget paths;
- retain compatibility endpoints only where external callers still exist.

Disabling v2 never deletes ledger/evidence data. Older versions ignore additive v2
records and caches through explicit schema versions.

## Implementation Ownership Matrix

| Area | Primary files |
| --- | --- |
| Request profile | new `server/lib/request-profiler.js`, `server/routes/chat.js` |
| Task scope | new `server/lib/task-scope.js`, `server.js`, `self-tools.js`, shell runner |
| Tool catalog/search | new catalog/search modules, `self-tools.js`, context gating, customization registry |
| Research | new `server/lib/research/*`, fetch route wrapper, tool registration |
| Prompt budgets | new budget manager, compression, context projection, chat provider adapters |
| Cache/reuse | action-result cache, research cache, output cache, chat dispatch |
| Loop/progress | chat route, session action limiter, run store, client activity UI |
| Effects/validation | new effects module, chat completion gates, browser verification inputs |
| Ledger/compaction | run ledger/store, context projection, history summarization |
| Telemetry/export | chat efficiency accounting, agent-runs routes, conversation export UI |
| Capability UX | prompts, generated capability catalog, activity renderers |

## Test Matrix

### Unit

- request classification and freshness;
- task-scope path/file/archive/traversal handling;
- catalog deferral, semantic ranking, policy filtering, and schema freezing;
- URL/IP/redirect/MIME/size security;
- extraction, chunking, ranking, dedupe, and citation contracts;
- token allocation and protected-result behavior;
- cache keys, TTL, validators, principal/policy scope, and in-flight coalescing;
- effect observation and UI-impact derivation;
- ledger serialization, restart recovery, and transcript redaction.

### Route Integration

- production chat loop with scripted model rounds;
- parallel research fetches and cancellation;
- provider unavailable and partial-source behavior;
- packaged cwd fallback;
- permission changes between cache write and reuse;
- actual UI mutation versus read-only HTML parsing;
- compaction with unresolved validation and source evidence.

### End to End

- exact news transcript replay;
- known URL summary;
- authenticated browser task remains in browser ownership;
- backend edit requires focused tests but no browser journey;
- frontend edit requires current internal browser journey;
- long engineering task obtains and consumes an approved tranche;
- stop/restart resumes without duplicate actions.

Extend at minimum:

- `tests/context-gating.test.js`;
- `tests/chat-lifecycle-hooks-route.test.js`;
- `tests/agent-efficiency-transcripts.test.js`;
- `tests/action-result-cache.test.js`;
- `tests/context-projection.test.js`;
- `tests/browser-routing.test.js`;
- `tests/playwright-session-host.test.js`;
- `tests/session-action-limiter.test.js`;
- `tests/conversation-export.test.js`.

Add focused suites for request profiling, task scope, tool discovery, research security,
research ranking, prompt budgets, effects, and transcript v2.

## Whole-System Acceptance Gates

The architecture is complete only when all gates pass together.

### News Regression

- no shell tool calls;
- no packaged cwd failure;
- no browser-verification requirement;
- at most three model rounds, where one round is one provider request/response pair;
- at most one discovery and one batch-fetch action under normal availability;
- bounded active research evidence target of 8,000 tokens or less;
- five to eight attributed sources with dates under the frozen normal-availability
  provider fixture; degraded live availability permits a clearly labeled partial
  answer rather than fabricated source count;
- repeated event coverage deduplicated;
- follow-up vocabulary question uses zero tools.
- deterministic replay p95 under 5 seconds excluding modeled provider/network delay;
- live benchmark records median/p95 over at least 20 runs with fixed region, clock,
  provider configuration, and source quota; target median under 60 seconds versus
  the recorded 184-second baseline.
- a claim-to-evidence evaluator verifies that every factual bullet is supported by
  at least one cited chunk; source count alone is not quality.

### General Efficiency

- active schema cost is measured and lower than the current broad-gating baseline;
- no repeated identical read executes while fresh;
- cache miss reasons and actual provider cache tokens are visible;
- oversized results remain recoverable and authorization-scoped;
- background compaction does not lose unresolved work or validation state.

### Correctness and Safety

- no cache reuse crosses project, conversation, principal, or policy boundaries;
- SSRF, redirect, DNS-rebinding, decompression, and oversized-body tests pass;
- read-only work cannot create mutation or UI-verification evidence;
- actual UI changes cannot complete without fresh valid evidence;
- cancellation leaves no owned shell, browser, or fetch process running;
- existing browser isolation and updater/package safety suites remain green.

### Performance

- warm deferred-tool search p95 under 100 ms on the Fauna catalog;
- warm research cache lookup p95 under 25 ms;
- host routing/budget overhead p95 under 100 ms excluding network/model time;
- benchmark at least 30 warm and 10 cold runs on recorded hardware/runtime;
- incremental host RSS under 256 MiB for the fixed 20-page research fixture and
  main-thread event-loop delay p99 under 100 ms during extraction/ranking;
- metrics report measured values and hardware context rather than promises.

## Build and Review Order

1. Evaluation harness and contracts.
2. Request profiler and validated task scope.
3. Secure research service and native tools.
4. Deferred tool catalog and discovery.
5. Unified prompt/evidence budget manager.
6. Fresh cache and in-flight coalescing.
7. Profiled loop, reservations, and progress.
8. Effect observation and validation provenance.
9. Durable ledger, provider state, and compaction.
10. Usage telemetry, transcript v2, prompts, and UX.
11. Full migration, packaged build, and all acceptance gates.
12. One production cutover, followed by legacy-path removal.

Each step may land behind the disabled feature flag for review, but none is a
user-visible completion claim. The task is done only after step 12.

## Risks and Decisions

- **Search provider availability:** ship a provider registry and bounded news-feed
  provider; do not promise general search without a configured/native provider.
- **Embedding privacy/cost:** lexical ranking is always available. Embeddings are
  optional, content-hash cached, provider-policy constrained, and never required
  for correctness.
- **Cache staleness:** freshness is explicit and visible; `today/live` requests use
  strict TTLs and refresh controls.
- **Shell effect observation:** filesystem observation proves local changes but not
  arbitrary external side effects. Risk permissions remain conservative and external
  mutation claims remain unknown unless a typed tool reports them.
- **Provider differences:** native deferred tools, stateful responses, prompt cache,
  and usage fields are capability-gated behind one adapter contract.
- **Plan size versus implementation:** this document is the authoritative scope.
  Work is not complete when only research or only routing has shipped.
- **Unknown action outcomes:** writes without reconciliation remain blocked after
  crash recovery; user-visible uncertainty is safer than duplicate mutation.
- **Evidence retention:** active evidence is pinned but bounded by quotas; quota
  exhaustion pauses the task rather than silently deleting proof.

## Definition of Done

- All phases are implemented behind the unified flag.
- Whole-system acceptance gates pass in development and packaged macOS runtime.
- The supplied news transcript replay meets its round, tool, evidence, citation,
  cwd, and validation targets.
- Existing engineering, browser, permission, output-reliability, updater, signing,
  and packaging regression suites remain green.
- Telemetry can explain actual token usage, estimates, cache outcomes, and validation
  decisions without exposing secrets.
- Migration and rollback are tested.
- The feature flag is enabled in one release and obsolete paths are removed only
  after a stability window.
