---
title: Indexer Handler Invariants
status: active
owner: eng
canonical: true
last_verified: 2026-09-02
doc_type: checklist
scope: indexer-envio
review_interval_days: 90
garden_lane: pr-checklists-process
---

# Indexer Handler Invariants

Use this checklist when changing Envio handlers, RPC effects, self-heal stages,
entity identities, or tests that drive those paths. For schema or dashboard
propagation, also apply [`stateful-data-ui.md`](stateful-data-ui.md).

## Entity identity and rollups

- Composite IDs must survive same-block writes. Parent ID plus timestamp is
  insufficient; include `chainId + blockNumber + logIndex` or
  `txHash + logIndex`.
- Lifetime aggregates such as cumulative critical seconds, breach count, and
  volume belong on the parent entity and are incremented by handlers. Hosted
  Hasura caps list queries at 1,000 rows, so client aggregation loses history.
- FX-pool durations use trading-seconds. Do not mix wall-clock and
  trading-second durations on one entity; the shared calendar is
  `shared-config/fx-calendar.json`.

## RPC cache and freshness

- Block-keyed RPC caches must be bounded with an LRU or block-height eviction;
  never retain one entry per block in an unbounded `Map`.
- Envio stores rate-limit state on each created effect object. In the multichain
  indexer, a provider-specific floor or burst policy must use a chain/provider-
  scoped effect object; never apply one chain's RPC limit to an effect shared by
  every chain. Keep preload and processing on the same selected object so
  identical-input deduplication still works.
- Envio V3 runs each handler in a concurrent preload pass and then an ordered
  processing pass. Any direct `context.effect(...)` whose key can be derived
  before writes must be requested before or inside the positive
  `context.isPreload` return, then reused with the identical effect + input key
  during processing. An event-only input is not a processing-only dependency.
- Start event-derived effects before any entity-dependent early return. A
  concurrent preload pass can see an empty lookup while ordered processing for
  the same event sees a row created by an earlier event in the batch.
- For effects whose eligibility depends on entity state, derive the condition
  independently in preload and processing; never carry eligibility across the
  phase boundary in a module-scoped `Set`, `Map`, or other mutable marker.
  Hosted Envio may run the passes in different workers or after a restart. Use
  the identical event-only effect key in both passes. If ordered processing
  newly exposes a row, take a bounded safe serialized exact-block path when the
  handler requires that event's state; otherwise fail closed with a documented
  ordered-state exemption. Do not substitute a later event's value for exact
  event/block state.
- Do not hide phase-bridging state in an imported handler helper. The blocking
  code-quality invariant starts at registered `indexer.onEvent`, `onBlock`, and
  `contractRegister` callbacks and follows TypeScript-resolved imported calls,
  transitive calls,
  callbacks, aliases, destructuring, and arguments. Every top-level handler
  binding is a potential module-state root regardless of initializer. The
  invariant rejects direct assignment, update, deletion, object/record write,
  and native collection/array mutator forms reached through those
  symbol-propagated paths. Returned module-state aliases and custom receiver
  methods that mutate through `this` still require manual review until
  [#1462](https://github.com/mento-protocol/monitoring-monorepo/issues/1462) is
  resolved. Deterministic read-only lookup state and module-initialization
  builders remain valid. A necessary processing-only write requires an adjacent
  `// phase-state-exempt: <reason>; ... #<issue>.` at each mutation call site;
  never exempt an entire binding. A bounded or rebuildable optimization cache
  whose loss can only repeat authoritative/idempotent work may instead use
  `// phase-state-cache: <why loss cannot change entity output>.` at each write.
- The blocking code-quality invariant rejects a direct effect that exists only
  after a positive preload return (including exact `maybePreloadPool(...)` and
  `maybePreloadBreaker(...)` wrappers)
  or after an earlier return-bearing branch. A call that must remain
  processing-only for ordered-state correctness, or is permanently bounded,
  must carry an adjacent call-site
  `// preload-effect-exempt: <ordered-state or bounded-cardinality reason>`
  comment. A comment on the preload guard does not suppress direct-effect
  checks.
- When code that preload cannot eagerly reach—after an entity-dependent return
  or a positive preload return—calls a helper that directly or transitively
  reaches `context.effect`, the invariant derives that boundary from TypeScript
  symbols. Declare the exact used set with one or more adjacent
  `// preload-effect-helpers: <helper names>` lines. Pair the declaration with
  a non-empty `// preload-handler-note: <reason>` line. Missing and unused
  declarations both fail so a broad handler marker cannot hide a future
  effect. A phase-stable event-derived filter is valid only when the effect is
  still awaited during preload; state that fact in the note. Do not exempt an
  effect that scales with swaps, reports, transfers,
  or another replay-traffic event stream merely for convenience. When preload
  would violate sequential state semantics, name the exact ordering invariant
  and track a preload-safe redesign.
- When adding an effect to a replayed handler, audit the event's historical
  cardinality and add preload-aware coverage. Processing-only correctness tests
  do not prove that hosted replay will batch the external calls.
- SortedOracles freshness is event-sourced. For a tracked feed without an
  `OracleFeedState`, only the first `OracleReported` or
  `OracleReportRemoved` may perform the bounded processing-only bootstrap: one
  exact-boundary `getTimestamps` call plus an effective expiry. When a currently
  referencing pool row was last persisted before the event block, use the
  parent block and apply the current log. Otherwise initialize exact
  block-close timestamps and expiry, then absorb that block's report/removal
  logs. Raw global/token expiry must come from the same boundary. Keep the
  timestamp-list effect provider-family scoped and uncached. Missing or
  malformed arrays, reporters, timestamps, or expiry fail the event before
  entity writes; never fall back to latest-block state.
- After bootstrap, apply `OracleReported` reporter/timestamp upserts and
  `OracleReportRemoved` deletions in block/log order, then recompute the upper
  median timestamp at sorted index `floor(count / 2)`. `MedianUpdated` consumes
  that state and `OracleRemoved` does not mutate it. Keep raw global/token and
  effective expiry in a per-feed `OracleExpiryState`: bootstrap it once at the
  same exact boundary, then apply both expiry events in block/log order. A zero
  token value derives the persisted global fallback; never read block-close
  state from inside an earlier config log. Never-tracked feeds must not perform
  expiry RPC or fail replay. Cover same-block ordering, flat reports, removals,
  malformed bootstraps, and absent state before changing this path.
- Envio delivers each event at least once. A batch cut inside a block commits
  that block's entity writes with `progress_block` set to the previous block,
  so the next start re-delivers the whole block against rows that already
  reflect part of it. An ordered state machine therefore detects an
  already-applied event at the handler layer — `isEventAlreadyApplied` in
  `oracleFeedState.ts` / `oracleExpiryState.ts` — emits one
  `context.log.warn` carrying `sortedOracles.replayedEventIgnored` and a
  `site=` naming the guarded helper, and returns the persisted row with no
  write. A handler told its event was a replay returns before any downstream
  write keyed by that event — the batch that first applied it committed those
  rows already, and nothing repairs an event-keyed row. Match the predicate to
  the orderings the transition behind that call site actually rejects: a wider
  one suppresses live state changes, so the expiry mirror uses
  `isEventBehindWatermark`. No predicate sees the re-delivered log that lands
  exactly on the watermark, so also treat a transition returning its input
  unchanged as a replay. A handler that mutates no field of the ordered row —
  `MedianUpdated` — has no watermark of its own to compare against: it advances
  the watermark to its own position when it applies, and a later arrival at or
  behind that position is the replay. The pure transitions keep throwing, so a
  call site that skips the predicate still fails closed. See
  [ADR 0105](../adr/0105-replayed-events-are-handler-layer-no-ops.md).
- Do not restore traffic-scaled `medianTimestamp` or `reportExpiry` effects to
  `OracleReported`, `OracleReportRemoved`, or `MedianUpdated`. A change to this
  replay contract requires a full replay, a replay-integrity marker bump with
  verifier regression coverage, and matching `OracleReportRemoved`
  registration in both mainnet and testnet configs.
- Local derivations from `lastMedianPrice` must use
  `hasFreshLiveMedian(pool, eventTimestamp)`, not merely `medianLive` or a
  non-zero price. The gate requires non-zero median, `medianLive`, `oracleOk`,
  known `oracleExpiry`, known `lastOracleReportAt`, and an unexpired report.
- Add stale-anchor regressions for every sibling path that recomputes
  median-derived deviation without a contract-provided value, including
  `OracleReported` fan-out and `upsertPool` calls from swap, mint, burn,
  update-reserves, and fee-only events. A fresh non-median reporter must not
  refresh a stale median anchor.
- Multi-getter effects use `Promise.allSettled` and distinct sentinels:
  `-1` means not attempted/retry; `-2` means the getter is absent/stop retrying.
  Every RPC helper catches synchronous `getRpcClient` failures.

### dRPC batching and oracle-bootstrap RPC

- **dRPC public JSON-RPC batches are capped at three calls.** The repo applies
  `{ batchSize: 3 }` to exact `drpc.org` hosts; do not replace it with viem's
  default 1,000-call batch.
- **Forno JSON-RPC batches are capped at 100 calls.** Forno rejects a larger
  batch whole with `too many RPC calls in batch request`, so the repo applies
  `{ batchSize: 100 }` to `forno.celo.org` and the Forno hosts under
  `celo-testnet.org`. A new public default RPC needs its batch limit measured
  before it inherits viem's default.
- Within the SortedOracles replay handlers (`OracleReported`,
  `OracleReportRemoved`, `MedianUpdated`), the bounded bootstrap above is the
  only oracle RPC a feed may run: the first tracked `OracleReported` or
  `OracleReportRemoved` performs one exact-boundary `getTimestamps` call, and
  raw global/token expiry comes from that same boundary into
  `OracleExpiryState`. Never-tracked feeds perform no expiry RPC, and
  traffic-scaled `medianTimestamp` or `reportExpiry` calls must never return
  to those handlers. Bounded reads elsewhere — the FPMM factory's
  deployment-time `reportExpiry`/`numReporters`/`medianTimestamp` bootstrap
  and state-sync's recovery `medianTimestamp` — are legitimate and out of
  scope for this rule.
- A missing or malformed bootstrap fails the event before any entity write and
  taints the running deployment; that candidate needs a clean replay, not a
  promotion.

## Self-heal coordination

When a new heal step changes Pool fields or entity-kind classification:

- Widen every gate-style predicate that consumes those fields across indexer,
  dashboard, and metrics bridge. Audit health/limit/rebalancer predicates,
  detail panels, list-row gates, hooks, SortedOracles handlers, and bridge
  filters instead of fixing only the initiating helper.
- Add new fields to every consuming GraphQL query: detail, list, and OG. Keep
  `metrics-bridge`'s `!pool.wrappedExchangeId` exclusion and its
  `wrappedExchangeId` query field so healed virtual pools cannot create phantom
  FPMM gauges. New bridge annotations should use isolated companion queries so
  older Hasura schemas degrade only that annotation.
- Decide cross-pass semantics before coding. If a flag depends on both legs of
  a pair and events may arrive separately, either revalidate cheap cached
  effects on every call or coordinate through a dedicated cross-pass helper.
  Schema defaults or `value > 0` truthiness do not prove the pair is complete.
- A retry gate must include required downstream side effects, not only entity
  fields. Partial state after a transient effect failure must not suppress the
  next repair attempt; an extra entity read is preferable to permanently
  incomplete state.
- Re-audit every RPC effect the merged heal pipeline can reach before extending
  tests. Seed each mock or use the harness; CI cannot depend on a developer
  machine's access to a live RPC.

## Vitest and RPC mocks

- `vitest.config.ts` owns the 60-second timeout. Do not add Mocha
  `this.timeout(...)` calls or Mocha reference pragmas.
- Multi-event integration tests stay hermetic. Seed RPC mocks before processing
  or use `test/helpers/indexerTestHarness.ts`, which waits for the local HTTP
  test bridge.
- Direct RPC tests that clear in-memory mocks and intentionally fall through to
  HTTP must await `expectHttpRpcMockFallback()` from
  `test/helpers/httpRpc.ts` before the assertion.

## Environment parsing

- Package env modules parse through Zod at module load. Fields with a safe
  numeric/enum fallback use `.catch(default)`, not `.default()`, so invalid and
  absent inputs both preserve the prior fallback behavior.
- Tests that mutate `process.env` after module load and dynamic computed-key
  reads stay direct; the static parse cannot observe later stubs.

## Cross-check before review

- Exercise dashboard-dependent queries against local Hasura with a
  representative high-history pool to expose row-cap assumptions.
- Prove new entity IDs under two writes in the same block.
- Apply the indexer author checks and applicable code-generation rows in step 3
  of the [PR operating card](../notes/pr-operating-card.md).
