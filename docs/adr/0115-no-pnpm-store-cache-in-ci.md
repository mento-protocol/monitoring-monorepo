---
title: CI does not cache the pnpm store
status: active
owner: eng
canonical: true
last_verified: 2026-12-24
scope: ci/process
date: 2026-12
doc_type: adr
review_interval_days: 90
garden_lane: adrs-architecture
---

# ADR 0115 — CI does not cache the pnpm store

## Status

Accepted (Dec 2026). Amends the pnpm store cache clauses of
[ADR 0078](0078-staged-verification-redesign.md) and
[ADR 0102](0102-github-hosted-runners-only.md). The cache trust rules for
Playwright and Trunk stay in force. The Foundry rule has no subject since CI
stopped installing Foundry (Dec 2026).

## Context

Every job that installs dependencies restored one shared pnpm store from the
Actions cache. The store was saved again under each new lockfile key after a
restore from the previous key, and nothing pruned it. It grew to 1.14 GB
compressed and 4.3 GB unpacked. The current lockfile needs 0.4 GB and 1.7 GB.

Measured on fresh `ubuntu-latest` runners, three times each
([run 51675654915](https://github.com/mento-protocol/monitoring-monorepo/actions/runs/51675654915)):

| Install                      | Restore | Install | Total (median) |
| ---------------------------- | ------- | ------- | -------------- |
| Full, with the store restore | 17-28 s | 11-16 s | 39 s           |
| Full, from an empty store    | none    | 18-23 s | 21 s           |

The restore did not remove the need for the npm registry: pnpm asks it for
release dates on every install to enforce `minimumReleaseAge`.

## Decision

CI jobs install from an empty store. The `pnpm-install` composite has no cache
steps. Its only input, `packages`, limits the install to the packages a job
needs. `check-pr-validation-boundary.mjs` allows cache restores and saves only
for the Playwright and Trunk paths, and rejects a `setup-node` cache.

## Alternatives considered

- **Prune the store before saving it.** Rejected: a 0.4 GB store still needs a
  download and an unpack of 1.7 GB, which costs about what the empty-store
  install does, and it keeps the save path and its trust contract.
- **Use the `setup-node` pnpm cache.** Rejected: its post step can save from a
  pull request job, which the cache trust rules forbid.

## Consequences

- An install takes about 18 s less in each job, and 8 GB of the 10 GB cache
  quota becomes free for the caches that do save time.
- Each job downloads its tarballs from npm. A registry outage that serves
  metadata but not tarballs now fails jobs that a warm store would have passed.
- Revisit this decision if npm download times rise above the restore time.
