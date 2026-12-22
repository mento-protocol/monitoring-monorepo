---
title: Self-host the production Envio indexer on one VM
status: active
owner: eng
canonical: true
last_verified: 2026-12-22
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
- Images build in Cloud Build as the stack's `indexer-builder` account,
  through `scripts/deploy/deploy-selfhost-image.sh`. The upload goes through
  the [ADR 0053](0053-explicit-deployment-source-staging.md) staging bucket,
  so the platform stack makes `indexer-builder` its third source reader,
  beside the Alloy and Metrics Bridge builders, and the wrapper is the staging
  contract's sixth callsite. `gcp_dev_members` get Service Account User on
  that builder only.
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

Verified before the VM existed, by running this image and `compose.yaml` on a
workstation (22 Dec 2026):

- The public GraphQL schema matches the hosted endpoint exactly (680 types, no
  differences), so every consumer query that validates on hosted validates
  here.
- `_meta` and `distinct_on` work. Aggregate fields do not exist. All 107
  tracked tables are select-only for `public`, capped at 1000 rows, with no
  write permissions.
- Hasura's connection runs with a 10 s statement timeout. Its console is off.
  Caddy answers only `/v1/graphql` and `GET /healthz`; `/v1/metadata`,
  `/v2/query`, `/v1/query` and `/console` return 404, and HTTP redirects to
  HTTPS. Postgres and Hasura publish no ports.
- A fresh database spends about a minute tracking tables in Hasura before the
  first sync (57 s on 16 CPUs; expect longer on 2 vCPUs). A restart skips this
  and resumes in under a second.
- Without `ENVIO_API_TOKEN` the indexer exits at the first HyperSync request
  and restarts in a loop.

## Alternatives considered

- **Stay on Envio Cloud** — rejected: higher cost, the shared query quota, and
  reindex-only deploys.
- **Cloud Run plus Cloud SQL** — rejected: [confirm Cloud SQL price against the
  VM], and the indexer is a long-running single writer that gains nothing from
  request scaling.
- **Plain RPC instead of HyperSync** — rejected: needs archive RPC throughput
  for Monad and Celo block times [confirm sync-time impact].
- **Build images on an operator's machine and push them** — rejected: the
  image would depend on that machine (Apple-silicon laptops build arm64; the
  VM is amd64) and leave no build record.
- **Grant the staging-bucket read from the `indexer-selfhost` stack** —
  rejected: it would put a source reader outside the platform stack's exact
  set, which the staging contract keeps in one place.

## Consequences

- Mento operates the VM. Until the January follow-up lands, deploys are
  manual (runbook), the only alert is the uptime check, and a snapshot restore
  is untested.
- The `Envio Effect Cache Invalidations` rule reads metrics that Envio Cloud
  exports. It goes quiet at cutover until Alloy ships the VM's `/metrics`.
- An envio upgrade or schema change still needs a full reindex. Without the
  January blue/green flow it means downtime or a second schema.
- The platform stack names `indexer-builder` by email because this stack owns
  the account. Apply `indexer-selfhost` before the next platform apply: until
  the account exists, the platform's grants to it fail.
- envio 3.19.0 is not GPL-3.0: its npm licence points to
  [Envio's licences](https://github.com/enviodev/hyperindex/tree/main/licenses).
  Envio states that they allow self-hosting and restrict offering indexers to
  third parties as a hosted service (EULA §3(i)); Mento runs its own indexer
  for its own consumers. EULA §2(iv) also bars running the HyperIndex software
  "as server Software" that users reach remotely. The public reaches Hasura,
  not the indexer, but the clause is broad, so Mento should get Envio's
  written confirmation for this use. HyperSync use runs on the paid Starter
  key.

## Evidence

- `indexer-selfhost/` (Compose, Caddyfile, Terraform stack) and
  `indexer-envio/Dockerfile`, PR [#].
- Data check against the hosted indexer at one block per chain, PR [#].
