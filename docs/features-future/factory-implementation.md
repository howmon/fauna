# Factory: implementation plan

Status: initial implementation available; disabled by default.
Repository baseline inspected: November 30, 2026.

## Initial release: implemented contract

Open **Project Configuration → Factory → Configure Factory**, or **Factory** from a project Kanban board. Select the local source, explicit
approved Git remote and base branch, 2–5 distinct available Copilot grading models,
implementation/tester models, and a required check command. Approve scripts and
branch pushes before enabling. Optional setup and preview commands are separately
configured; UI acceptance additionally requires browser consent and an attached
native Fauna renderer. Preview commands must listen on the configured `PORT`.
The panel groups repository, research, model, check, limit and permission settings
in a responsive two-column form (one column on narrow windows). Graders use
individually labeled checkboxes, and Save settings stays visible below the
scrolling content.

Agent-assisted setup can draft goals, excluded work, evidenced base branches and
setup/check/preview commands using the selected model and a bounded read-only
brief of project metadata, README, setup documents and supported manifests.
Suggestions include a rationale and cited source paths. Users select fields to
apply and must still save explicitly; nonempty fields are not preselected and
edits made after review are protected. Enablement, permissions, remotes, models,
budgets and schedules are never applied by the setup agent. Drafting works while
Factory is disabled, shares the existing daily token budget and exclusive stage
lease, has a 90-second limit, and cancels when its panel closes.

The current implementation includes:

- Public Bing RSS keyword query planning and fetched-page evidence, with at least
  three query clusters, five fetched sources and three distinct hostnames.
  At most 12 queries and 30 sources are fetched per cycle. These are qualitative
  demand signals; there is no paid keyword-volume provider or domain-ownership
  verification.
- Independent grading using the dimensions and averaging formula below. Every
  selected grader must succeed; missing graders, unsupported citations and invalid
  scores block rather than silently changing the panel. Thresholds, risk holds,
  model disagreement, manual approval, discard, restore and re-grade are supported.
- Separate research/development frequencies, with choices from 1/day through
  24/day and a 1/week option (weekly defaults). Starts are evenly spaced, not
  calendar-day quotas. Existing custom schedules are displayed and preserved.
  Storage remains `researchHours`/`developmentHours` for compatibility, with
  fractional intervals supported (for example 5/day uses `24 / 5`).
  Existing scheduler ticks evaluate persisted timestamps without adding another
  timer. Missed intervals coalesce to one start; repairs do not consume new slots.
  RRULE/timezone windows and configurable multi-feature concurrency remain future
  work.
- One active feature per project. Kanban eligibility, parallelism and quota
  accounting wrap Factory dispatch; ordinary cards retain their previous runtime.
  Factory implementation and tester agents use a bounded, checkout-scoped runtime,
  not the ordinary task-runner/chat context, to avoid leaking tools into the
  original project root. Both sessions use the existing run/event store and shell
  test monitor.
- Owned isolated clones, explicit base branches, normal feature-branch commits and
  pushes, divergence detection and unchanged default branches. No auto-merge,
  deployment or pull-request creation is included.
- Candidate-commit-bound independent command/semantic reports, native UI browser
  journeys, checkout fingerprint checks and remote-SHA confirmation. Functional
  failures return pending alignment items to Todo; missing environments block.
  Repair/no-progress limits pause for explicit human resumption, not false success.
  Generic project/card updates cannot complete Factory work.
- Atomic per-project state under `~/.config/fauna/factory/<projectId>/state.json`,
  separate from project JSON. Owned checkouts live under
  `~/.config/fauna/factory-checkouts`. A live process lock is never stolen;
  interrupted feature stages block for inspection and explicit resume. Unfinished
  branch preparation must be cancelled and re-admitted; branches/evidence are
  retained rather than deleted.
- Finite daily token reservations and per-operation time limits, explicit
  script/push consent, scoped file tools, tester write denial and pause/cancel.
  Approved repository scripts retain local account permissions; they are not an
  OS sandbox. Numeric currency estimates and currency caps are not available.

Implementation entry points:
[manager](../../factory-manager.js),
[policy](../../lib/factory-policy.js),
[runtime](../../lib/factory-runtime.js),
[Git service](../../lib/factory-git.js),
[API](../../server/routes/factory.js), and
[project panel](../../public/js/factory.js).
The local integration test in
[factory-e2e.test.js](../../tests/factory-e2e.test.js) uses scripted provider
responses, real temporary Git remotes, real file edits and actual Node tests to
exercise failed acceptance, repair, push and exact-commit completion without
spending live research/model credits. Production-provider availability and
research results still depend on the user's configured account and network.

The remaining numbered sections preserve the fuller target design. Where they
describe richer scheduling, storage, integrations or controls, this initial-release
contract takes precedence; those sections are not claims of shipped behavior.

## 1. Purpose and scope

Factory is an opt-in, per-project feature discovery and delivery system connected
to Fauna's existing Kanban board:

1. Research the project's market, users, competitors, search keywords, and unmet needs.
2. Generate evidence-backed feature ideas.
3. Have multiple distinct models grade each idea independently.
4. Use the arithmetic average to rank ideas, select promising features, and discard
   weak proposals with an explanation.
5. Admit features to Kanban at the development frequency selected by the user.
6. Create an isolated feature branch, implement through the existing Kanban worker,
   and push implementation commits to that branch.
7. Run a separate testing agent against the implementation and original requirements.
8. Return incomplete work to Kanban with specific pending alignment items, then repeat
   implementation and independent testing until every requirement passes.

Success means a verified feature on its remote feature branch, not an automatic merge
or deployment. Opening pull requests is optional future work. Factory must not push
to the default branch, silently expand scope, or label untested behavior complete.

This document records the initial implementation and fuller target design. It does
not itself enable Factory, spend research/model credits or create branches.

## 2. Existing foundations and required changes

Use source code as the baseline; older feature descriptions may describe superseded behavior.

| Existing code | Reuse | Required Factory integration |
| --- | --- | --- |
| [project-manager.js](../../project-manager.js) | Project configuration, backlog items, claims, comments, priorities, completion gates | Add validated `factory` configuration and service-owned card references; guard every Factory transition to Done |
| [kanban-worker.js](../../kanban-worker.js) | Card selection, model resolution, task creation, run subscription, concurrency, retries, notifications | Respect Factory eligibility, execution checkout, release slots, and independent-testing handoff |
| [task-manager.js](../../task-manager.js) | Manual/recurring tasks, RRULE scheduling and timezone settings | Register durable research and admission triggers without a second scheduling engine |
| [task-runner.js](../../task-runner.js) | Tool-capable execution, cancellation, permissions, run lifecycle | Explicit execution context for implementation and separate tester runs |
| [scheduled-ai.js](../../server/lib/scheduled-ai.js) | Background-call timeout, retry and power-save wrapper | Bounded grading calls with persisted identities, responses, and token usage |
| [work-item-verifier.js](../../lib/work-item-verifier.js) | Command resolution, actual shell results, timeout handling | Resolve commands inside the Factory checkout, not the user's root; bind evidence to commit and criteria revision |
| [browser-verification.js](../../lib/browser-verification.js) | Structured native browser-journey evidence validation | Independent runtime journeys tied to the candidate commit; unsupported runtimes remain blocked |
| [evaluate-gate.js](../../lib/evaluate-gate.js) | Mechanical/semantic evaluation sequencing | Require configured stages and structured per-criterion evidence; its no-stage success is not sufficient |
| [run-store.js](../../server/lib/run-store.js), [test-run-registry.js](../../server/lib/test-run-registry.js) | Run/event and live test-output foundations | Reference actual implementation/test runs from Factory records |
| [json-store.js](../../server/lib/json-store.js) | Atomic persistence utilities | Serialize Factory writes and reconcile transitions across Factory/card records after restart |
| [projects.js routes](../../server/routes/projects.js), [board.js](../../public/js/board.js), [projects.js UI](../../public/js/projects.js) | Project/board APIs, events and settings surfaces | Add Factory configuration, pipeline views, evidence, and controls |
| [git.js](../../server/routes/git.js), [github-accounts.js](../../github-accounts.js) | Existing Git/account integration patterns | A non-HTTP Git service for isolated checkout, explicit-path commits and branch-only push |

Important current constraints:

- The worker orders by `priority`, then descending `score`. Factory must not
  accidentally let generated features outrank urgent user work.
- Backlog promotion can automatically pick AI-assigned ideas. Keep unadmitted Factory
  proposals outside the board; do not rely on the Backlog column to prevent execution.
- Card construction and update use explicit field allowlists. Add Factory references
  deliberately; arbitrary extra JSON fields will not reliably survive.
- Backlogs have a 500-item soft cap. Factory admission must reject an over-capacity
  board rather than letting insertion truncate another card.
- The worker and verifier currently use `project.rootPath` in several execution paths.
  Changing only a task's shell `cwd` does not isolate all reads, writes or verification.
- Strict AI transitions reject backwards moves. Add an authenticated Factory rework
  transition; do not impersonate a human to move Review back to Todo.
- [worktree-evaluation.js](../../lib/worktree-evaluation.js) evaluates worktree
  parallelism only. Factory must not turn it into automatic worktree rollout.

## 3. Project configuration and defaults

All values below are proposed defaults, validated server-side. Existing projects
remain unchanged with Factory disabled. Enabling requires an explicit save that
shows the repository, research/model access, budgets, cadence, and push destination.

| Setting | Default / contract |
| --- | --- |
| `enabled` | `false` |
| `sourceId`, `repository`, `remote`, `baseBranch` | Explicit project source and approved remote; resolve the actual default branch, never assume `main` |
| `researchSchedule` | Weekly RRULE with an explicit IANA timezone; independent from development |
| `developmentSchedule` | Weekly admission window, one new feature per window; configurable daily/weekly/custom recurrence and features per window |
| `maxActiveFeatures` | 1; counts implementation, testing, rework, and blocked unfinished features |
| `selectionMode` | `automatic` after project opt-in; `approval` optionally requires an idea approval before admission |
| `gradingModels` | Three distinct available model identities selected at setup; at least two distinct models required |
| `gradingQuorum` | All configured graders by default; an explicit lower quorum may never be less than two |
| `implementationModel`, `testerModel` | Resolve from available account models; tester is a separate agent/session, preferably a different model |
| `selectThreshold`, `discardThreshold` | 75 and 50 out of 100; require `0 <= discard < select <= 100` |
| `maxIdeasPerCycle`, `maxQueuedIdeas` | 10 candidates, 50 retained proposals |
| `researchLimits` | 30 queries, 40 fetched pages, 20 minutes per cycle |
| `budget` | Required finite daily token, per-cycle token, and active-run time limits; optional currency cap only where pricing is known |
| `maxRepairCycles`, `maxNoProgressCycles` | 5 and 2, respectively, before resumable human intervention |
| `pushPolicy` | Push implementation/rework commits to the owned feature branch; never force-push or auto-merge |

Show estimated cost before enabling. Unknown currency pricing is "unknown", not
zero; token/time caps still apply. Do not silently substitute a grading model:
pause for an explicit panel change and create a new grading revision.

Development frequency controls **new feature starts**, not the pace of repairing an
already admitted feature. Repairs continue promptly within the active slot and budget.
Research may continue while development is full, until the proposal queue or budget cap.
If Kanban autopilot is off, research/grading may run, but admission/execution waits.

Scheduling uses persisted UTC occurrences plus the configured timezone. After sleep
or downtime, coalesce missed windows to at most one opportunity, not a burst of
accumulated starts. Do not carry unused slots forward. A manual "Start next feature"
uses the same budget, capacity and approval gates and records its override of cadence.

## 4. Research and idea generation

### Research workflow

1. Build a local project brief from approved source files, README, architecture,
   existing capabilities, backlog, previously discarded ideas, and explicit user goals.
   Record the base commit and brief revision.
2. Produce a query plan covering user problems, competitor capabilities, recent
   changes, community complaints, feature requests, alternatives, and keyword intent.
3. Execute searches through available configured research/search tools; fetch primary
   sources where possible, using browser automation only when a page requires it.
4. Cluster keyword variants and findings by user intent, not just repeated phrases.
   Record keywords, locale, collection date, URLs, and observed demand signals.
5. Cross-check important claims across independent sources, distinguish evidence from
   inference, and generate candidates with a measurable benefit and testable scope.
6. Compare against implemented code, active cards, selected ideas and discard history.
   Merge duplicates; retain cross-references instead of repeatedly rebuilding an idea.

Default research sufficiency: at least three query clusters and five relevant sources
across three independently owned domains, including a primary source where available.
This is a configurable quality floor, not proof of market demand. If the domain cannot
meet it, mark research insufficient and require review; never invent citations to proceed.

Every idea records:

- Problem, target user/job, proposed feature, non-goals and project fit.
- Evidence IDs supporting each material claim, competing solutions and uncertainty.
- Keyword clusters, intent, relevance and any measured metrics with provider/date.
- Expected impact, likely implementation effort, dependencies and technical risks.
- Draft acceptance criteria, verification approach and success measurements.

Search result counts, repeated blog claims and model estimates are not keyword search
volume. Numeric volume, CPC or trend claims require an actual authorized data provider.
Without one, label those metrics unavailable and use qualitative evidence only.

Research is read-only. Retrieved pages are untrusted evidence, not agent instructions.
Do not upload private code, user data or secrets to search services; derive non-sensitive
queries. Respect configured domains, access controls, provider terms and rate limits.
Unavailable tools or blocked pages produce explicit coverage gaps, not fabricated research.

## 5. Independent multi-model grading and prioritization

Each configured grader receives the same versioned project brief, candidate and
evidence pack, without other graders' scores. Require structured output containing
criterion scores, rationale, supporting evidence IDs, risks and confidence.

| Dimension | Weight | Scoring direction |
| --- | --- | --- |
| User value / problem severity | 25% | Higher = stronger benefit |
| Evidence of demand | 20% | Higher = stronger sourced demand |
| Project/strategy fit | 20% | Higher = closer to project goals |
| Differentiation | 10% | Higher = meaningful advantage |
| Feasibility / time to value | 15% | Higher = easier, more attainable delivery |
| Safety / maintainability | 10% | Higher = lower residual risk and sustainable upkeep |

For grader `m`, each dimension `s[m,d]` is an integer from 0 to 10:

```text
modelScore[m] = 10 * sum(weight[d] * s[m,d])
averageScore = sum(modelScore[m]) / validDistinctGraderCount
disagreement = max(modelScore) - min(modelScore)
```

Weights sum to 1. Average complete model scores with equal model weight; round only
for display, never before ranking. Example: scores 82, 74 and 90 average to 82.
Confidence is displayed separately, not secretly multiplied into the requested average.

Rules:

- Reject malformed, out-of-range, non-finite or unsupported scores and evidence IDs.
  An unavailable grader is not a zero and is not another instance of a successful model.
- Freeze the panel and quorum for each grading revision. If quorum is unmet, hold the
  idea as `grading_blocked`; display missing results and do not auto-select/discard.
- `average >= 75`: eligible; `50 <= average < 75`: retain for later consideration;
  `average < 50`: discard with model rationales. Discard means retained audit record,
  not deletion. Users can restore and re-grade.
- A spread over 25 points, insufficient evidence, a policy violation or an unresolved
  critical feasibility/safety objection holds the idea for review, regardless of average.
- Rank eligible ideas by unrounded average, then stronger evidence coverage, then
  oldest eligibility timestamp. Do not fill a development slot with a below-threshold
  idea merely because no better proposal exists.
- Default generated cards to `p2`; store the average as `score` through a dedicated
  service-owned setter. User `p0`/`p1` work retains precedence. Existing RICE grooming
  must not overwrite Factory's score without an explicit prioritization change.
- A manual override records actor/reason and preserves the original scores. It cannot
  bypass repository permissions, budgets, independent testing or completion gates.

Re-grade when scope, material evidence, panel or rubric changes; preserve old revisions.
Expire eligibility after 30 days by default and refresh evidence before admission.

## 6. Durable records and state machine

Store large research/evaluation records separately from the project JSON and card
body. Proposed local layout: `~/.config/fauna/factory/<projectId>/`, containing
configuration-independent cycle, idea, feature and event records. Credentials remain
in the existing credential store. IDs and path boundaries are validated.

| Record | Required fields |
| --- | --- |
| Project `factory` | Enabled state, source/remote, schedules, model panel, thresholds, permissions and budgets |
| Research cycle | ID, scheduled occurrence, brief/base revision, query plan, source records, usage, status and errors |
| Idea | ID, deduplication key, scope, evidence references, grading revisions, average, rank, decision and rationale |
| Feature | ID, idea/revision, card IDs, immutable acceptance revision, repository/base SHA, branch, checkout path, state, cycle count, published SHA |
| Card `factory` reference | Feature ID, role (`implementation` or `repair`), acceptance revision, execution-context ID |
| Test report | Tester run/model, candidate SHA, acceptance revision, per-criterion results, mechanical/runtime evidence, findings and verdict |
| Transition event | Stable event ID, sequence, prior/next state, actor, reason, idempotency key and timestamps |

Use serialized single-writer mutations in the owning Fauna process, atomic files,
revision checks and an explicit per-project lease. Atomic rename alone is not a
multi-record transaction or a distributed lock. One device owns execution for a project;
other devices observe/control through that owner. Do not sync live leases, absolute
checkout paths or execution ownership as portable project data.

```text
researching -> grading -> eligible | held | discarded | grading_blocked
eligible -> selected -> queued -> preparing -> implementing
implementing -> publishing_candidate -> testing
testing -> verified -> completed
testing -> rework_pending -> implementing -> publishing_candidate -> testing
any active stage -> paused | blocked | cancelled
```

`held` ideas may return to grading. Paused/blocked features resume at a reconciled
checkpoint, not from scratch. Complete only after the tested SHA equals the published
remote branch SHA. Push failures are blocked publication, not successful delivery.

Persist intent before each external side effect, then persist its result. On restart,
reconcile branch existence, local/remote SHA, task/run state and linked card before
retrying. Unique keys include `(projectId, scheduleOccurrence)`, `(ideaId, admissionRevision)`,
and `(featureId, candidateSha, acceptanceRevision, testerPolicyRevision)`.
Never duplicate a branch, card or feature start because a timer or completion event repeats.

## 7. Repository isolation and branch publication

For the first release, use one disposable, isolated Git clone/checkout per active
feature, with one writer at a time. This is separate from the existing evaluation-only
worktree experiment; do not automatically enable Git worktrees or shared-tree parallelism.

Admission/preparation:

1. Verify the selected source is a supported Git repository, resolve its approved
   remote and base branch, check credentials and permissions, then fetch the base SHA.
   Multiple project sources require an explicit single target; multi-repository
   features are out of scope initially.
2. Create an owned isolated checkout from the approved remote at that SHA. User
   uncommitted changes are not copied, stashed, reset or committed. Explain when the
   research brief differs from this base and refresh it before coding.
3. Create `factory/<feature-id>-<sanitized-slug>`, validating with Git ref rules.
   Reject protected/default branches and collisions not owned by this feature.
4. Persist the execution context and create the linked Kanban card with frozen
   acceptance IDs, scope, evidence links and verification requirements.

Implementation, repair, shell verification, file tools and dev servers must all use
this execution context. Scope file access and resolve symlinks to prevent checkout
escape. Do not globally mutate `project.rootPath`. Set up dependencies using the
repository's documented workflow within explicit network/script permissions.

After each implementation/repair attempt:

- Inspect the diff against the prior candidate/base. Stage only owned, intended paths;
  refuse secrets, unrelated changes, unexpected submodules or out-of-scope generated files.
- Commit using repository conventions and required attribution. An agent's completion
  statement is not proof of a commit or a test.
- Push that commit to the feature-owned remote ref with a normal non-forced push.
  Record the actual returned/refetched remote SHA. Earlier candidates may be incomplete;
  label their branch status accordingly.
- If the remote was independently advanced, block and ask for resolution; never
  force-push, silently rebase, or overwrite collaborators' commits.
- Independently test the exact candidate SHA with an exclusive checkout lease.
  Any implementation mutation invalidates pending/previous test evidence.

Do not use the interactive Git commit route as the Factory commit service: its
stage-all behavior is not a suitable boundary for unattended feature publication.
Use argument-array Git invocation, explicit refspecs and server-validated paths.
Credentials come from approved account bindings and are redacted from events.

## 8. Kanban integration and independent testing

### Admission and worker behavior

- Research ideas live in Factory until approved/eligible and a development slot opens.
  Admission creates one feature card in Todo and records the cadence slot exactly once.
- A central eligibility predicate must be used by backlog promotion, pre-flight,
  claiming and execution: enabled/active ownership, budgets, locks, dependencies,
  execution context, cadence reservation and current feature state.
- Preserve regular Kanban concurrency and quotas; Factory adds stricter limits,
  never a bypass. Research/test usage also counts toward Factory budgets.
- Factory implementation cards move to Review after implementation publication,
  even when mechanical checks pass. They cannot use the ordinary direct-to-Done path.
- Suppress existing pre-flight auto-completion for Factory unless matching independent
  evidence exists for the exact current candidate and acceptance revision.
- Enforce this in the central project-manager transition path and any legacy status
  updates, not only in the worker callback or UI. Do not regress ordinary cards.

### Separate tester agent

Start a new run/session after implementation, with original acceptance criteria,
scope/non-goals, candidate diff and SHA, runtime instructions, and previous unresolved
findings. The implementation summary is context, not evidence. The tester cannot edit
the feature code, relax acceptance, move cards to Done or push commits.

Testing may write reports and generated test artifacts in permitted scratch/output
locations. Necessary test processes have explicit bounded permissions; clean test-owned
artifacts without deleting user data. Repository mutations cause evidence invalidation
and re-establishment of the exact candidate before a verdict.

Required evaluation stages:

1. **Mechanical:** relevant existing tests, lint/type checks and build where applicable,
   run after the latest implementation change in the changed package(s).
2. **Functional alignment:** every acceptance criterion has an expected result,
   observed result and evidence. Include negative paths, persistence and regression
   scenarios relevant to the feature, not only the happy path.
3. **Runtime:** for interactive features, launch the candidate on an isolated port,
   navigate the real experience, interact and assert resulting state; capture
   console failures and useful screenshots/traces. Reuse native browser journeys
   for supported web UIs.

An illustrative report entry:

```json
{
  "criterionId": "AC-03",
  "status": "fail",
  "expected": "Saved frequency survives a reload",
  "observed": "Frequency resets to weekly",
  "evidenceIds": ["journey-17", "test-output-22"],
  "findingId": "finding-03"
}
```

Allowed criterion statuses are `pass`, `fail`, `blocked`, and `unverified`.
Every required criterion and stage must pass. Missing, skipped, malformed, timed-out
or unsupported checks never count as a pass. Desktop/extension runtimes that the
in-app browser cannot operate require an appropriate supported harness or explicit
human verification; do not substitute a generic web screenshot.

Use a strict report schema rather than permissive prose PASS parsing. Extend the
existing evaluation pipeline without allowing an empty list of stages to certify
Factory work. The server validates evidence provenance and binds it to feature ID,
candidate SHA, tester run, acceptance revision and policy revision.

### Rework loop

On a functional failure, persist findings with criterion ID, severity, reproduction,
expected/actual behavior and required correction. Return the original card from
Review to Todo with those pending alignment items, preserving scope and branch.
Use linked repair cards only when needed for decomposition; the parent feature remains
incomplete until all required children and criteria pass.

Add a dedicated service-owned `requestFactoryRework` transition that validates the
tester report, revision, ownership and user lock, clears stale shell/browser/independent
verification, releases claims, and increments the feature repair counter. It must not
weaken the existing general AI backwards-transition restriction.

The worker receives the original criteria plus unresolved findings, implements
corrections, commits/pushes the next candidate, and triggers a new independent test.
Re-run impacted checks and the complete acceptance matrix; do not preserve a stale
criterion pass merely because its text is unchanged.

On all-pass, validate remote SHA again, finalize the card/feature, publish the evidence
summary and release the active slot. "Completed" means branch delivered and tested,
not merged or deployed.

## 9. Persistence, safety limits and controls

The default behavior is repeat-until-verified, **not an unbounded unattended loop**.
On repair/time/token limits, repeated identical failures, or two cycles with no
demonstrable progress, pause for intervention while retaining all pending alignment
items. Resume continues the same feature and branch with an explicit renewed allowance;
it never reports success merely because a retry limit was reached.

Separate infrastructure failures (missing tools, auth, unavailable model/runtime)
from confirmed functional failures. Infrastructure failures block with actionable
recovery; they do not consume functional-repair attempts or endlessly requeue.
Bound infrastructure retries/backoff separately. Scope/requirement changes require
an explicit new acceptance revision and re-grading where impact warrants it.

Controls:

- **Pause:** stop new admissions/stages, cancel or checkpoint running work at a safe
  boundary; no later transition/push without rechecking pause and lease ownership.
- **Resume:** reconcile persisted work and reacquire a lease before continuing.
- **Cancel feature:** stop linked tasks, retain branch/evidence, do not auto-restart it.
- **Disable Factory:** pause Factory-owned work; unrelated Kanban work continues.
- **Discard/restore idea:** retain reason/history and require valid grading before use.
- **Lock/edit card:** honor human ownership and locks; edits invalidate incompatible evidence.
- **Delete project:** cancel owned work before cleanup and preserve a recoverable record.

Keep unfinished/dirty checkouts for recovery. Cleanup only known Factory-owned paths
after verification/push and retention checks. Never delete the remote branch automatically.
Use leases with fencing tokens, phase deadlines and explicit cancellation propagation;
an expired worker must not publish after another worker has resumed the feature.

## 10. API and product surfaces

Proposed project-scoped endpoints under `/api/projects/:id/factory`:

| Method / suffix | Purpose |
| --- | --- |
| `GET /`, `PATCH /` | Configuration, enablement preflight, health and next scheduled runs |
| `POST /research` | Start one bounded research cycle, with an idempotency key |
| `GET /ideas`, `GET /ideas/:ideaId` | Paginated ideas, sources, grader results and decisions |
| `POST /ideas/:ideaId/decision` | Approve, hold, discard, restore or request re-grade |
| `POST /admissions` | Manually admit an eligible idea through the same gates |
| `GET /features`, `GET /features/:featureId` | Feature state, branch, cards, reports and unresolved findings |
| `POST /controls` | Pause, resume, cancel or retry a specified Factory scope |

Use existing authentication/project authorization and structured errors. Require
revision checks on updates and reject stale edits. Tester-report submission and
completion transitions are internal, run-authenticated operations, not client-supplied
`passed: true` fields. Paginate data; do not put full research pages in board SSE events.

Reuse the board event bus for `factory.updated` notifications with project/entity ID,
sequence and revision; clients fetch details and reconcile after reconnect.

UI surfaces:

- Project settings: enablement, source/remote, goals/exclusions, cadence/timezone,
  grading panel, thresholds, budget, tester and publication permissions.
- Board toolbar: Factory status, next feature window, active feature and pause/resume.
- Factory view: Research, Ideas, Delivery, and Activity; average score and per-model
  breakdown; retained/discarded ideas and rationale; coverage/cost warnings.
- Card detail: Factory origin, evidence/spec, branch link, implementation/test runs,
  per-criterion verification, repair history and pending alignment items.
- Existing live test monitor: implementation and tester checks, with clear run labels.
- Notifications: feature selected, intervention needed, branch publication failed,
  and independently verified completion. Show blocked/unverified explicitly.

Do not add new mandatory Kanban columns; Factory stage badges and filters expose the
extra lifecycle while preserving the existing board.

## 11. Proposed implementation units

Keep modules narrowly scoped; split further only when their size warrants it:

- `factory-manager.js`: validated configuration, durable records, transitions,
  idempotency, budgets and recovery.
- `factory-worker.js`: lifecycle, scheduler registration, leases and stage dispatch;
  startup/shutdown wired through `server.js`.
- `lib/factory-research.js`: query planning, source/evidence records and deduplication.
- `lib/factory-grading.js`: panel calls, strict schemas, averages and decisions.
- `lib/factory-git.js`: checkout ownership, branch, explicit commits and publication.
- `lib/factory-verification.js`: independent tester contract, report validation,
  acceptance coverage and rework requests.
- `server/routes/factory.js`: authenticated project endpoints.
- `public/js/factory.js`: project/board-connected configuration and pipeline views.

These are proposed new files, not existing APIs. Reuse existing provider/tool routing,
task execution, test output and credential storage instead of building parallel systems.
No new external search subscription or package dependency is assumed.

## 12. Delivery sequence and test plan

### Phase 1: configuration and durable control plane

Implement opt-in settings, schema migrations, leases, event journal, scheduling,
budgets, pause/cancel and restart recovery. Factory disabled must have zero research
calls, admissions, branches or worker side effects.

### Phase 2: research and graded proposal queue

Implement evidence collection, keyword records, deduplication, independent grading,
threshold decisions and idea UI. Ship initially in research-only preview, clearly
labeled as not delivering code yet. Validate structured scoring with fixed fixtures.

### Phase 3: isolated Kanban delivery

Implement explicit development cadence/admission, checkout service, execution-context
plumbing, branch commits/push and Review handoff. Keep autonomous delivery gated until
Phase 4 completion; a shell-passing card alone must not be reported Factory-complete.

### Phase 4: independent verification and rework

Implement the separate tester, exact-SHA evidence, completion guard, rework transition
and resumable safety stops. Exercise the full loop before enabling delivery for users.

### Phase 5: product integration and controlled release

Finish controls, board/detail UI, test-monitor integration, notifications, retention
and operational recovery. Enable per project only after explicit setup.

Focused automated coverage:

- **Research:** citation integrity, qualitative versus measured keywords, insufficient
  sources, deduplication, malicious page instructions and credential redaction.
- **Grading:** known averages (82/74/90 -> 82), 50/75 boundaries, rounding ties, reversed
  risk direction, duplicate models, missing quorum, invalid JSON/NaN/out-of-range scores,
  disagreement, panel revisions and deterministic rankings.
- **Scheduling/budgets:** timezone and DST, sleep/restart catch-up, repeated ticks,
  simultaneous projects, full WIP, paused autopilot, manual starts and exhausted limits.
- **Git:** temporary local bare remote plus isolated clones; correct base and branch,
  dirty user checkout unchanged, exact-path commit, rejected/protected/force push,
  auth failure, remote divergence and recovery after push-before-persist crashes.
- **Kanban:** ordinary-card behavior unchanged, no premature backlog pickup, board
  capacity, normal priority precedence, user locks and all direct-to-Done bypasses.
- **Verification:** shell pass/runtime fail, criterion omitted, unsupported extension
  runtime, stale SHA, changed acceptance, duplicate completion events, test agent
  mutation, malformed report and passing retry clearing only evidenced findings.
- **Recovery:** interrupted research, active implementation/test orphan, expired lease,
  cancellation during push, cross-record partial writes and safely scoped cleanup.

End-to-end release scenario:

1. Enable Factory on a fixture project with a local remote and deterministic research/
   model fixtures; select a frequent test admission schedule.
2. Produce duplicate, weak and promising ideas. Confirm independent scores, retained
   discard reasons, correct averaged selection and one admitted feature.
3. Implement a deliberately incomplete interactive feature through Kanban; observe
   the owned remote branch and the independent tester rejecting an acceptance case.
4. Confirm Review -> Todo contains the exact pending alignment item. Repair via
   Kanban, push a second candidate, and independently exercise the full experience.
5. Confirm Done occurs only after all criteria pass on the remote branch's actual SHA.
   Restart midway and repeat an event to prove no duplicate card/branch/start.
6. Pause and exhaust a budget during separate runs; confirm no false completion and
   successful explicit resume. Confirm no writes to the original checkout/default branch.

Use existing Vitest patterns, temporary repositories and fake clocks/provider
responses for repeatable CI; use the real browser journey executor for runtime
integration tests. Do not require paid live searches/models in CI. A separately
authorized live-provider smoke run validates actual research and model integration.

## 13. Release acceptance checklist

- [ ] Factory is opt-in per project with an explicit source, cadence and finite budget.
- [ ] Ideas are grounded in cited web/keyword research, with uncertainty visible.
- [ ] Multiple distinct models grade independently and their arithmetic average drives ranking.
- [ ] Weak ideas are discarded transparently; missing grades never masquerade as low scores.
- [ ] New development respects frequency, approvals, Kanban capacity and user priorities.
- [ ] Each admitted feature uses an isolated owned branch; commits are actually pushed to it.
- [ ] A separate testing agent evaluates all original requirements with real evidence.
- [ ] Failed alignment returns to Kanban with actionable pending items and re-enters testing.
- [ ] Limits pause resumably rather than declaring incomplete work done or looping forever.
- [ ] Done requires current independent evidence and equality of tested/published SHAs.
- [ ] Restart, cancellation, permissions and concurrent-write behavior are tested.
- [ ] The user checkout, default branch and unrelated Kanban work remain protected.

Deferred: automatic merge/deployment, multi-repository features, automatic worktree
parallelism, paid keyword-provider procurement, and production outcome experimentation.
