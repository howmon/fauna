# Persistent agent runtime: resume work after sleep, window closure and restart

**Status:** First implementation, foreground desktop chat. The contract and gates below remain targets.

### Implemented scope

- New ordinary user turns save a run reference on admission. After hydration or a broken response, the window polls a project/conversation/turn-scoped display snapshot. Replay does not dispatch tools. The widget and browser RPC channel is not transferable: missing targets fail rather than moving to another window.
- The host holds optional idle-sleep prevention for execution, not the response socket. Suspend gates new rounds and tool dispatch; wake/unlock release the gate. Transient provider failures before visible output retry with bounded backoff, discarding incomplete calls. A broken response after visible output requires review.
- A provider abort before visible output or a finish signal can retry twice, including on turns without a durable turn ID. Stop, interruption, shutdown and HTTP errors do not trigger abort retries. Reconnection does not dispatch partial calls or replay completed tools.
- Restart is opt-in, off by default. The single desktop host marks eligible model boundaries synchronously on graceful quit. The next host checks the previous PID, journal, controls and action history; a hydrated window reconstructs the request from the saved user turn. The host compares request, provider and capability fingerprints, consumes one generation, and carries forward action usage, plan and historical evidence. This is not provider-native session resume.
- Missing turn references, changed context, agent overrides, explicit local provider configuration, attachments, approvals, prior visible output, non-allowlisted tools and abrupt termination are outside automatic recovery. Review interrupted work in Runs. A pending tool approval can be resolved while its host lives; a dead host's callback is retired, never implicitly approved.
- Still pending: full mid-tool continuation, transferable renderer RPC, multi-host leasing, recovery latency instrumentation and physical sleep/update release validation. No p95 target below has been certified.

**User outcome:** Close the laptop during step 12 of a 20-step task. On reopening,
the same conversation shows the last saved progress immediately. Once the machine
and provider are ready, work continues without a new user message. If Fauna cannot
tell whether step 12 submitted an invoice, it stops there and explains why.

**Core decision:** Reattach before restarting. The host owns execution; a window
observes it. Replaying events updates the UI and must never execute a tool.
Start with the existing local server, not a new daemon or storage engine.
Local work cannot run while the machine is asleep or the app is fully quit.
Continuous execution in either case requires a separately running host and is
outside this release.

## Recovery contract

| Interruption | Host decision | What the user sees |
|---|---|---|
| Switch projects, close a window or reload a renderer | Keep a healthy owner. Reattach by conversation and run ID. If a tool needs the missing renderer, wait for the original target. | Saved progress, then live updates. No new turn. |
| Sleep, network loss or provider stream interruption | Check owner and stream health after wake. Keep a live stream; recover a lost one only from a confirmed boundary. | Reconnecting, then the same task. Stop remains available. |
| Graceful app restart or update | Record eligible active runs before shutdown. After startup, claim each once and validate its checkpoint. | Restored task or a specific reason it cannot resume. |
| Explicit quit | Respect the recovery setting. Never keep a hidden worker running after Quit. | Saved history; resume automatically only if enabled for quit. |
| Crash, power loss or ambiguous owner | Inspect the journal and prove the old owner is gone. Initially offer reviewed recovery only. | Interrupted, with last confirmed action and next safe step. |
| Waiting for input, sign-in or permission | Restore the decision, not an approval. Expired grants require a fresh decision. | The original question or a renewed permission request. |
| Cancelled, completed or intentionally stopped | Never restart. Cancellation wins over timers, pending claims and new connections. | Final status; queued follow-ups stay paused after Stop. |

## Starting point in Fauna

- [Chat route](../../server/routes/chat.js): disconnect detaches the response and
  rejects pending renderer calls. Execution can outlive the connection, but the
  loop still lives inside the request. Durable event append errors can be ignored.
- [Run store](../../server/lib/run-store.js) and [run routes](../../server/routes/agent-runs.js):
  run IDs, numbered events, controls, pauses and replay already exist. Startup
  marks confirmed dead runners failed. The stream sends at most 5,000 historical
  events before subscribing. [Chat UI](../../public/js/chat.js) polls for up to
  five minutes after disconnection and reconstructs only part of the live state.
- [Checkpoint](../../server/lib/run-checkpoint.js) is a bounded prompt summary,
  not a complete recovery record. [Turn ledger](../../server/lib/turn-ledger.js)
  can reconcile some interrupted direct file overwrites by comparing bytes.
- [Electron lifecycle](../../main.js) handles wake for Kanban, keeps macOS alive
  after the last window closes and allows roughly 300 ms before forced exit.
  Chat needs its own wake handling and a bounded shutdown flush.

## Delivery order and acceptance gates

### 1. Make reattachment reliable without restarting execution (P0)

1. Extract a host-owned run supervisor from the chat route. Keep the existing
   submission API as an adapter. Separate start, attach, detach, steer and cancel.
   Preserve per-conversation admission, workspace locks and original tool scope.
2. Give each logical run a stable ID and each execution attempt a monotonically
   increasing generation. Only the current owner can dispatch actions, settle
   results or finalize. Serialize claims in the single host; require an atomic
   cross-process claim before allowing multiple hosts to share a store.
3. On window startup, resolve open conversations against host records. Restore
   the last committed UI snapshot and cursor, then drain subsequent events in
   order. Subscribe before catch-up, buffer live arrivals, deduplicate by run and
   event ID, and fetch a fresh snapshot on any gap. Never skip a page just because
   the summary is terminal.
4. Use one reducer for live and replayed text, activity, plans, queue receipts,
   steering acknowledgements, permissions and outcomes. Replayed tool requests
   must not call the browser or open duplicate dialogs. Upsert the assistant
   message by turn ID, including if it finished with all windows closed.

**Gate:** Reload two windows during one run, then replay 5,001+ events with a
concurrent completion. One owner, one final answer, no missing or duplicate
events, no extra model request, no tool replay. Keep other projects isolated.

### 2. Make checkpoints safe for execution recovery (P0)

Persist a versioned recovery record separate from the compact model summary:

| Group | Required state |
|---|---|
| Identity | Run, turn, attempt, conversation, project, canonical root and agent |
| Intent and progress | Original request references, accepted plan and dependencies, work items, verification revision, remaining budgets, last control and event IDs |
| Execution | Provider/model identity, optional resumable session reference, last complete exchange, pending action IDs, outstanding decisions, interruption reason |
| Compatibility | Schema version, policy and tool fingerprints, input hashes, browser target identity and required attachment references |

Write at admission, before dispatch, after settlement, on plan/control changes
and before graceful shutdown. Treat the journal as authoritative: persist an
action's dispatch intent before the effect, its result before advancing, then
atomically replace the snapshot with its covered event ID. Recover an outdated
index from the journal tail. If persistence fails, stop new effects and surface
the error. Never persist credentials, raw provider tokens, private reasoning or
permission grants in the recovery record. Reacquire secrets from current settings.

**Gate:** Kill the process at each boundary, including between journal append and
index update. Restore the same plan and control position or fail closed. A
corrupt record, missing attachment or unsupported version must not start a run.

### 3. Handle sleep and transient connectivity (P0)

- On suspend, stop new dispatch where possible. Do not depend on a final sleep
  notification. Exclude sleep from stream-stall timers; do not extend permission
  expiry or erase action budgets.
- Coalesce wake, unlock and network-change notifications into one recovery pass.
  Show cached state immediately. Check the local owner first; do not reconnect a
  healthy provider stream or wait for internet access to display history.
- For interrupted online work, wait for provider readiness using bounded backoff
  and jitter. Initial policy: 1, 2, 4, 8, then 15 seconds between checks, capped
  at two minutes. Remain visibly offline after the cap; retry on connectivity
  change or explicit Retry. Cancel pending timers on Stop or another suspend.
- If the provider supports native resume, use its documented session/turn
  mechanism. Otherwise rebuild from committed user messages, completed tool
  exchanges and the checkpoint. Discard incomplete tool arguments. Mark partial
  output interrupted rather than appending regenerated text twice.

**Gate:** Simulate ten minutes asleep, delayed Wi-Fi, repeated unlocks and a
broken provider stream. Verify no false timeout, no duplicate call and no
automatic resend of the user prompt. Repeat on a real Mac with lid close/open.

### 4. Resume eligible work after restart (P0)

Before graceful shutdown, stop admission, record active runs, drain pending
writes and acknowledge the flush before exiting. A missed deadline is an
unclean shutdown, not a successful save. At startup, inspect recovery records
before the current dead-runner sweep finalizes them.

For each candidate, in order:

1. Check recovery policy, cancellation, pending decisions and live ownership.
   Claim one generation; reject stale acknowledgements and concurrent claims.
2. Revalidate workspace, current permissions, agent, tools, model availability
   and target. Never substitute the visible project, another browser tab or a
   different provider silently.
3. Reconcile every unsettled action using the table below. Refresh affected
   evidence when files, environment or execution boundaries changed. Preserve
   completed plan steps as history, not proof.
4. Resume the first safe pending step. Record acceptance or refusal against
   the original turn. On missing acknowledgement, query state before retrying.
   If recovery itself crashes, require review rather than looping at startup.

| Last known action state | Recovery |
|---|---|
| Reserved, provably never dispatched | Recheck policy and dispatch once if still needed. |
| Settled | Consume the recorded result. Do not execute again. |
| Interrupted read | Repeat only if still authorized, needed and classified read-only. |
| Direct overwrite with matching bytes | Record the observed file state; rerun relevant checks. |
| Unknown shell, deployment, payment, message or browser submission | Seek an authoritative receipt or inspect the outcome without mutation. If unresolved, stop for review. Never assume failure means nothing happened. |

**Gate:** Restart during a read, edit, test, approval and simulated invoice
submission. No duplicate external effects, skipped approvals or stale success
claims. Stop during startup must prevent all subsequent dispatch.

### 5. Settings, visibility and rollout (P1)

- Offer **Off**, **After automatic restart** (proposed default after validation)
  and **After restart or quit**. Reattaching to a live owner is independent of
  permission to restart stopped work. Keep crash recovery manual initially.
- Optional idle-sleep prevention: off by default, AC-only option, release when
  work finishes or waits for input. Never override deliberate sleep or lid close.
- Show the last confirmed step, interruption reason and next action in Chat and
  Runs. Offer Stop, Retry or Review as appropriate. Record recovery latency,
  duplicate claims rejected and unresolved effects without logging prompt text.
- Ship behind separate reattachment and automatic-recovery flags. Start with
  observation-only eligibility decisions, enable live reattachment, then opt-in
  restart recovery. Roll back by disabling new claims without deleting records.

**Release targets:** p95 saved-state display within 1 second of renderer readiness;
p95 reattachment within 2 seconds of local host readiness; safe recovery dispatch
within 5 seconds of all prerequisites becoming ready. Measure separately from
provider response time. Require zero duplicate mutations or approval bypasses in
the fault-injection suite. These are targets, not measured results.

Extend [run-store tests](../../tests/run-store.test.js), [route tests](../../tests/agent-runs-route.test.js),
[chat lifecycle tests](../../tests/chat-lifecycle-hooks-route.test.js) and
[renderer tests](../../tests/conversation-viewport.test.js). Use fake clocks and
a disposable provider for deterministic failures, plus packaged Electron tests
for window closure, app update, normal quit and real sleep/wake.

## VS Code references

Source snapshot: [`microsoft/vscode@1f08f96`](https://github.com/microsoft/vscode/tree/1f08f96634cf50b6cb6377b259a990298902bbb5).
Adapt the lifecycle contracts, not the transport or SDK assumptions.

- [Reconnect replay and snapshot fallback](https://github.com/microsoft/vscode/blob/1f08f96634cf50b6cb6377b259a990298902bbb5/src/vs/platform/agentHost/node/protocolServerHandler.ts#L1950)
- [Wake and scheduled-work readiness](https://github.com/microsoft/vscode/blob/1f08f96634cf50b6cb6377b259a990298902bbb5/src/vs/platform/agentHost/node/agentHostSystemWakeService.ts)
- [Restart eligibility and acknowledgement](https://github.com/microsoft/vscode/blob/1f08f96634cf50b6cb6377b259a990298902bbb5/src/vs/platform/agentHost/node/chatContributions/resumeAfterRestart/resumeAfterRestartService.ts#L265)
- [Restart policy](https://github.com/microsoft/vscode/blob/1f08f96634cf50b6cb6377b259a990298902bbb5/src/vs/platform/agentHost/common/agentHostSchema.ts#L773) and [idle-sleep prevention](https://github.com/microsoft/vscode/blob/1f08f96634cf50b6cb6377b259a990298902bbb5/src/vs/platform/agentHost/node/agentHostKeepAwake.ts)
