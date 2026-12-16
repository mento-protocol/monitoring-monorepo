---
title: Self-host the production Envio indexer on one VM
status: active
owner: eng
canonical: true
last_verified: 2026-12-16
scope: repo-wide
date: 2026-12
doc_type: adr
review_interval_days: 90
garden_lane: adrs-architecture
supersedes: ADR-0002
---

# ADR 0114 — Self-host the production Envio indexer on one VM

**Status:** Accepted (Dec 2026), in force. Supersedes
[ADR 0002](0002-envio-hosted-indexer.md).
**Scope:** repo-wide (indexer topology)

## Context

Envio Cloud costs $300 a month and its shared query quota has returned HTTP 429
"Tier Quota" to the dashboard and the metrics bridge. Every hosted deployment
reindexes from the start blocks, and the plan allows three deployments.
ADR 0002 rejected self-hosting for its operating burden. HyperSync removes the
archive-node part of that burden: the indexer still reads events from
HyperSync with one paid key, so only Postgres, Hasura and the indexer process
move in-house.

## Decision

- Run the same indexer code (envio 3.19.0, `config.multichain.mainnet.yaml`,
  `schema.graphql`) on one on-demand e2-standard-2 VM in `mento-monitoring`
  (europe-west1). Docker Compose runs Postgres 18.3, Hasura v2.43.0, the
  indexer and Caddy. Caddy serves only `/v1/graphql` and `/healthz` at
  `https://indexer.mento.org` with a Let's Encrypt certificate.
- Postgres, the Envio effect cache and Caddy's certificates live on a 50 GiB
  data disk with hourly snapshots kept 72 hours. The boot script never formats
  a disk that should hold data.
- The public Hasura role is read-only with Envio's 1000-row response limit
  (the hosted cap the dashboard already pages around) and no aggregate fields.
  Hasura's connection carries a Postgres statement timeout.
- One Starter HyperSync key with overage on. The `indexer-selfhost` Terraform
  stack owns the VM, disk, snapshots, static IP, firewall, runtime secret,
  image registry and an uptime check.
- Consumers switch by changing the platform stack's `hasura_url`. Rollback is
  setting it back to the hosted endpoint, which stays live until the
  decommission step.

Measured at the first full sync [fill in from the go/no-go check]:

| Measure                                               | Value |
| ----------------------------------------------------- | ----- |
| HyperSync requests/min per chain, sync                | [ ]   |
| HyperSync requests/min per chain, at tip              | [ ]   |
| Full sync time                                        | [ ]   |
| Peak RAM / CPU                                        | [ ]   |
| Postgres size / `.envio/cache` size                   | [ ]   |
| Monthly run cost (VM, disk, snapshots, IP, HyperSync) | [ ]   |

## Alternatives considered

- **Stay on Envio Cloud** — rejected: higher cost, the shared query quota, and
  reindex-only deploys.
- **Cloud Run plus Cloud SQL** — rejected: [confirm Cloud SQL price against the
  VM], and the indexer is a long-running single writer that gains nothing from
  request scaling.
- **Plain RPC instead of HyperSync** — rejected: needs archive RPC throughput
  for Monad and Celo block times [confirm sync-time impact].

## Consequences

- Mento operates the VM. Until the January follow-up lands, deploys are
  manual (runbook), the only alert is the uptime check, and a snapshot restore
  is untested.
- The `Envio Effect Cache Invalidations` rule reads metrics that Envio Cloud
  exports. It goes quiet at cutover until Alloy ships the VM's `/metrics`.
- An envio upgrade or schema change still needs a full reindex. Without the
  January blue/green flow it means downtime or a second schema.
- The envio EULA and HyperSync terms were checked for this use [record the
  outcome].

## Evidence

- `indexer-selfhost/` (Compose, Caddyfile, Terraform stack) and
  `indexer-envio/Dockerfile`, PR [#].
- Data check against the hosted indexer at one block per chain, PR [#].
