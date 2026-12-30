---
title: Envio logs diagnose; Prometheus and Grafana alert
status: active
owner: eng
canonical: true
last_verified: 2026-08-21
scope: indexer-envio / metrics-bridge / alerts
date: 2026-07
doc_type: adr
review_interval_days: 90
garden_lane: adrs-architecture
supersedes: ADR-0018
---

# ADR 0052 — Envio logs diagnose; Prometheus and Grafana alert

**Status:** Accepted (Jul 2026), in force. Supersedes
[ADR 0018](0018-indexer-observability-loki.md). The fresh-marker requirement for
CDP SystemParams readiness is loosened by the amendment in this record.
**Scope:** indexer-envio / metrics-bridge / alerts

## Context

The hosted indexer emits structured `context.log.error` events and Envio Cloud
retains commit-scoped runtime logs. ADR 0018 expected Envio logs to reach Loki
and drive Grafana alerting. Repository inspection found no Loki ingestion,
LogQL rule, indexer log dashboard, or indexer Loki rule. Read-only Grafana
inspection on 2026-07-26 found no Loki labels over the preceding 30 days and
no Envio/Indexer dashboard. The existing `Envio Effect Cache Invalidations`
rule is Prometheus-backed.

Envio Cloud logs remain useful evidence, including runtime failures and
restarts on the active deployment. They are not a repository-owned paging
transport.

## Decision

- Envio Cloud logs are a **commit-scoped diagnostic surface**. Operators pin a
  deployment commit and use
  `pnpm deploy:indexer:logs "$COMMIT" --errors-only --since 2h` for entries
  Envio explicitly marks as errors. The provider's
  `--level error` option alone can include stdout-carried records and is not an
  exact error-only view.
- Prometheus metrics and Grafana rules are the only repository-owned indexer
  alerting plane. An event that requires warning or paging must expose an
  owned metric and have a Grafana rule with severity and routing. A
  `context.log.error` event alone creates no alert.
- CDP SystemParams readiness requires both the per-market
  `mento_cdp_system_params_loaded` state and a fresh unlabeled
  `mento_cdp_last_successful_poll` marker. The marker advances only after the
  metrics bridge completes a successful CDP query and publishes the full CDP
  bundle. Query failures and malformed updates retain the last bundle while
  the marker ages. The CDP marker owns CDP freshness; the FPMM
  `mento_pool_bridge_last_poll` gauge and bounded poll-error labels do not.
- Handlers continue to use structured `<area>.<event>` names. Do not add Sentry
  to the hosted indexer.
- Current structured error families are diagnostic-only:

  | Family                                       | Source                             | Classification                                                                                                                                                                                |
  | -------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `sortedOracles.oracleExpiryStateUnavailable` | `handlers/oracleExpiryState.ts`    | Diagnostic-only; the handler throws, so a state entity written in the failing transaction would roll back. Existing oracle-down and freshness rules own sustained operator impact.            |
  | `sortedOracles.oracleFeedStateUnavailable`   | `handlers/oracleFeedState.ts`      | Diagnostic-only; the handler throws, so a state entity written in the failing transaction would roll back. Existing oracle-down and freshness rules own sustained operator impact.            |
  | `liquity.systemParams.deadContract`          | `handlers/liquity/systemParams.ts` | Diagnostic-only; one possible exact cause of the generic `mento_cdp_system_params_loaded` incomplete state, which has warning coverage.                                                       |
  | `liquity.systemParams.diagnosticFailed`      | `handlers/liquity/systemParams.ts` | Diagnostic-only; this secondary `getCode` diagnostic runs after primary parameter reads fail. Persistent primary failure leaves `systemParamsLoaded=false`, which the generic warning covers. |

  `envio_effect_cache_invalidations_count` is separately represented by the
  Prometheus-backed `Envio Effect Cache Invalidations` Grafana rule; it is not
  emitted by one of the structured handler error families above.

- `sortedOracles.replayedEventIgnored` (`handlers/oracleFeedState.ts`,
  `handlers/oracleExpiryState.ts`) is a structured **warning**, not an error
  family. It marks a SortedOracles event the persisted row already reflects,
  which Envio's at-least-once delivery makes routine after a restart; see
  [ADR 0105](0105-replayed-events-are-handler-layer-no-ops.md). Read it with
  `pnpm deploy:indexer:logs "$COMMIT" --level warn --since 2h` and grep the
  token — `--errors-only` narrows to errors and will not show it. Each line
  carries a `site=` field naming the guarded helper, because one event can
  reach more than one. It gets no
  alert rule for the same reason the families above get none.

## Amendment — SystemParams warning bridges short data gaps

[#2775](https://github.com/mento-protocol/monitoring-monorepo/pull/2775) loosens
the fresh-marker requirement above for the `CDP System Parameters Not Loaded`
warning. A sample still counts only under a marker younger than 90 seconds, but
the rule now carries the last such sample for at most 6 minutes. The warning can
therefore rest on a poll about 7.5 minutes old. Before, every gap closed a firing
warning and restarted the 10-minute wait of a pending one; the query had 64 gaps
of up to 5 minutes in the 90 days before this change. The carry is shorter than
the wait, so one sighting before a long outage cannot fire.

Grafana's `KeepLast` was rejected for this rule: it has no time limit, so a
pending warning could fire on arbitrarily old data. The marker still owns CDP
freshness, and poll errors and bridge liveness keep their separate rules.

## Alternatives considered

- **Restore Loki ingestion and LogQL alerting** — rejected: no repository-owned
  ingestion or rule exists, and it would create a second alerting plane.
- **Treat Envio error logs as alerts** — rejected: queried logs have no owned
  rule, severity, routing, or delivery guarantee.
- **Add Sentry to the indexer** — rejected: the hosted runtime does not need a
  second application-error integration when Prometheus/Grafana owns alerts.

## Consequences

- The four structured families remain diagnostic surfaces. Issue [#1624](https://github.com/mento-protocol/monitoring-monorepo/issues/1624)
  adds generic warning coverage for persistent incomplete CDP SystemParams
  state, gated by a fresh successful query and publication marker. It does not
  turn `deadContract` or `diagnosticFailed` into alert labels, and the generic
  state does not identify one exact cause.
- Existing operators use status and metrics to assess deployment health, then
  inspect the exact deployment's bounded error logs. A deployment is not
  healthy merely because a log query returns data or no error records.
- Any future log shipper, Loki rule, dashboard, Sentry integration, or new
  indexer alert metric is a separate architecture and implementation change.

## Evidence

- Active Envio production deployment `b5d14b7` was `prod` on 2026-07-26.
  `pnpm deploy:indexer:status b5d14b7 --json` and
  `pnpm deploy:indexer:metrics b5d14b7 --json` showed each configured chain
  caught up.
- `pnpm deploy:indexer:logs b5d14b7 --level error --since 7d --limit 100 --json`
  returned stdout records as well as explicit error records.
  `--errors-only` preserves that provider-side narrowing and then locally keeps
  only `level: error` or an `error` object. The wrapper fixes this mode at
  Envio's maximum 100-record page size and fails closed when that page is full;
  narrow `--since` and retry instead of treating a capped result as clean.
- Live Grafana checks found the `grafanacloud-logs` and `grafanacloud-prom`
  datasources healthy, zero Loki labels over 2026-06-27 through 2026-07-26,
  no Envio or Indexer dashboard, and the normal `Envio Effect Cache
Invalidations` rule with `service=indexer` and `severity=warning`.
- `alerts/rules/rules-indexer.tf` defines the Prometheus-backed effect-cache
  invalidation rule. Oracle freshness rules consume `mento_pool_oracle_*`
  metrics in `alerts/rules/rules-fpmms.tf` and `rules-vp-oracles.tf`.
- `indexer-envio/src/handlers/oracleExpiryState.ts` and
  `indexer-envio/src/handlers/oracleFeedState.ts` log their named bootstrap
  failures and then throw. `indexer-envio/src/handlers/liquity/systemParams.ts`
  retains `systemParamsLoaded=false` when primary parameter reads fail and
  emits `diagnosticFailed` only if the secondary `getCode` diagnostic also
  fails.
- `metrics-bridge/src/cdp-metrics.ts` publishes the bounded readiness and
  freshness gauges. `metrics-bridge/test/cdp-metrics.test.ts` and
  `metrics-bridge/test/poller.test.ts` pin their publication, recovery, and
  failure semantics. `alerts/rules/rules-cdps.tf` defines the warning, and
  `scripts/alerts/alert-rules-lint.test.mjs` pins its evaluation and routing
  contract.
- [Issue #1561](https://github.com/mento-protocol/monitoring-monorepo/issues/1561)
  is the task record for this supersession.
