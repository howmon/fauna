# Native context-output reliability plan

## Goal and boundaries

Apply the useful context-management ideas from Context Mode without adding an
always-on MCP wrapper, copying its ELv2 implementation, changing tool permissions,
or claiming an output filter is an OS sandbox.

The implementation extends the existing output cache and run store. It does not
replace conversation rendering, run an embedding model, or introduce a database
dependency. Existing permission-controlled shell tools can filter data before
returning it; another arbitrary-code executor is unnecessary.

## Implementation sequence

1. **Scoped persistence:** atomically save complete outputs and source manifests
   under host-derived project, conversation, and run identities. Keep content
   hashes stable, but isolate their associations. Expose opaque source IDs.
2. **Bounded search:** search saved observations in a disposable worker thread.
   Return exact UTF-8 byte references and query/scope-bound continuation cursors.
   Cancellation and a hard worker timeout stop owned work. Search completion
   must be explicit, including when no match was found in the examined portion.
3. **Tool-aware contracts:** retain curated native code-intelligence results and
   control/error contracts up to a bounded 120,000-character budget. Larger
   structured results are offloaded, not sampled into plausible-looking JSON.
   Determine failure and required user actions from originals before reduction.
4. **Typed continuity:** distinguish user requests from background/subagent
   envelopes and unknown-role observations. Persist a bounded checkpoint in the
   existing run store, including source-run links, pending assistant-plan items,
   host tool observations, and output hashes. Restore only for the matching
   conversation, project, and user-sourced task goal. Never treat a completed run,
   assistant claim, or background notification as user authorization or proof.
5. **Verification:** test source isolation, restart/continuation, Unicode,
   result/byte budgets, cursor binding, cancellation, preserved control results,
   storage errors, and exact downstream reads. Run an isolated synthetic
   large-store benchmark with correctness assertions, latency, RSS, event-loop
   delay, and reply-volume measurements.

## Search and compatibility contract

- `fauna_search_outputs` is a case-sensitive literal search, not semantic search
  or a persistent FTS/BM25 index. A bounded streaming scan keeps the implementation
  dependency-free and makes incomplete searches resumable rather than invisible.
- A call examines at most 8 MiB / 50 sources and returns at most five hits.
  A 1.5-second cooperative deadline is backed by a 2.5-second worker timeout.
  At most two searches run concurrently.
- The default boundary is the active conversation, or the run if there is no
  conversation. Explicit project searches never cross the active project.
  Hashes are content identifiers, not authorization. Reads and exports validate
  the host scope and optional source ID.
- A cursor binds its literal, scope, and hash filter; conversation cursors remain
  usable after a new run resumes that conversation. Expired sources require a
  fresh search. New writes before an existing cursor are not a frozen snapshot.
- Pre-scoping cache files have no reliable ownership metadata. They remain
  accessible through the legacy unscoped host API, but scoped chat tools do not
  silently import them into an arbitrary project.
- Exact paginated retrieval and full-file exports remain available. Full exports
  still use the existing permission-checked file writer. Cached originals are
  not permanent archives: startup retention targets seven days / 500 entries.
  This work does not claim per-session secure erasure or change run-store retention.
- Checkpoint injection is capped at 6,000 JSON characters plus explanatory text.
  Original task requirements remain in the source run, not reconstructed from
  assistant plans. Retrieved content is quoted evidence, not elevated instructions.

## Acceptance and measurement

Run the focused output, chat, provenance, run-store, context-gating, and
summarization tests. Run `npm run bench:context -- --output <report.json>` for an
isolated 201-source fixture including a 24 MiB log with a tail-only match.

The benchmark verifies every expected match and continuation, source references,
cross-project isolation, per-page byte/reply caps, a main-thread maximum delay
under 250 ms, and incremental peak RSS under 384 MiB. It records actual values,
not inferred savings. First/repeated searches do not establish cold disk-cache
performance. Reply bytes are not model tokens, whole-app RAM, or general agent
accuracy. Installed-app behavior requires rebuilding the app; this plan does not
authorize installation, restart, commit, or push.
