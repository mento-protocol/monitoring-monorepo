---
title: Envio HyperIndex Hosted is the indexer; deploy via a dedicated envio branch
status: archived
owner: eng
canonical: false
last_verified: 2026-12-16
superseded_by: ADR-0114
scope: repo-wide
date: 2026-03
doc_type: adr
review_interval_days: 90
garden_lane: adrs-architecture
---

# ADR 0002 — Envio HyperIndex Hosted is the indexer; deploy via a dedicated `envio` branch

**Status:** Accepted (Mar 2026); superseded by [ADR 0114](0114-self-hosted-envio-indexer.md)
(Dec 2026). Historical decision retained.
**Scope:** repo-wide (indexer topology)

## Context

We need historical + live indexing of FPMM pools, oracles, breakers, the v2
Broker, bridges, and reserve-yield across Celo, Monad, Polygon, and Ethereum,
exposed as a queryable API — without running our own indexing infrastructure or
archival RPC.

## Decision

Use **Envio HyperIndex on Envio's Hosted Service** as the indexer. The production
indexer is driven by a dedicated `envio` deploy branch that Envio watches; code
lands on `main` normally and is pushed to `envio` only when the indexer changes.
Deployments are built, synced, verified, and then **explicitly promoted** to the
static production endpoint, with a defined rollback path.

## Alternatives considered

- **Self-hosted subgraph / custom indexer** — rejected: operational burden of
  archival nodes, reorg handling, and sync ops we don't want to own.
- **Auto-deploy the indexer on every `main` push** — rejected: indexer changes are
  rare; a deploy branch avoids constant reindexes and keeps promotion deliberate.

## Consequences

- A promote step gates production: sync a deployment, verify rows, then promote —
  the endpoint hash is static and doesn't change on redeploy.
- Schema-additive changes ship with their consumers in one PR. The indexer may
  preload and sync before merge with `--no-promote`; after merge, promotion
  requires an equivalent protected-`main` indexer tree and explicit production
  authorization.
- Rollback is re-promote-if-live else rebuild+resync; both are scripted.

## Evidence

- `e6ed54ea` (2026-03-04) Envio hosted migration plan; `1ec14042` deploy-branch strategy.
- Full workflow + rollback in [`docs/deployment.md`](../deployment.md); `deploy:indexer*` scripts.
- Indexer scope in [`indexer-envio/AGENTS.md`](../../indexer-envio/AGENTS.md).
