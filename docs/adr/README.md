---
title: Architecture Decision Records
status: active
owner: eng
canonical: false
---

# Architecture Decision Records

This is the decision log for the monitoring monorepo: the **why** behind the
architecture, so a new human or agent can understand how the system got its
shape without archaeology through 1000+ merged PRs.

Each ADR records one decision that (a) constrains how future work must be done,
(b) had a real alternative, and (c) whose rationale is not obvious from reading
the code at the call site. Bug fixes, dependency bumps, one-off features, and
no-direction refactors are deliberately **not** here — they are noise at this
altitude.

## How to read this

- **Onboarding?** Skim the `repo-wide` and `ci / process` groups first (ADRs
  0001–0010) — that is the system in ten decisions. Then read the group for
  whatever package you are about to touch.
- **About to change something?** Find the ADR that governs it. If your change
  contradicts an accepted ADR, that is a design conversation, not a drive-by edit.
- An ADR tells you _why_. It is **not** a substitute for verifying current
  behavior in code, config, or a live endpoint before you act — see
  [`docs/context-standards.md`](../context-standards.md).

## Lifecycle

Frontmatter `status` follows the repo metadata contract (`draft` = proposed and
not in force; `active` = in force; `archived` = superseded/deprecated). The ADR's
own lifecycle (Proposed / Accepted / Superseded by ADR-NNNN) lives in the body's
**Status** line. In-force ADRs are `canonical: true` and covered by the
context metadata check (there is no age-based re-verification check since
2026-11-10).
Supersede an ADR by adding a new one and flipping the old one to
`status: archived` with a `superseded_by:` pointer; do not silently rewrite
history.

## Adding an ADR

Making an architectural decision in a PR? Record it here, in the same PR. The
"does this need an ADR / how do I write one" procedure lives in
[`docs/pr-checklists/architecture-decisions.md`](../pr-checklists/architecture-decisions.md);
`pnpm adr:check` reminds you when a change adds a package, Terraform stack, or
workflow without an ADR (see [ADR 0033](0033-adr-process-and-gate.md)).

## Index

### repo-wide

| ADR                                          | Decision                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| [0001](0001-monorepo-independent-deploys.md) | One pnpm+Turbo monorepo; each service deploys independently                         |
| [0002](0002-envio-hosted-indexer.md)         | Envio HyperIndex **Hosted** is the indexer; deploy via a dedicated `envio` branch   |
| [0003](0003-hasura-graphql-read-api.md)      | Hasura auto-GraphQL over Postgres is the read API                                   |
| [0004](0004-two-alert-planes.md)             | Two alert planes: Grafana metric thresholds + event-driven QuickNode→Cloud Function |
| [0005](0005-context-as-product.md)           | Context is product: canonical/non-canonical authority model + metadata contract     |

### ci / process

| ADR                                                         | Decision                                                                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [0006](0006-github-issues-backlog.md)                       | GitHub Issues (not `BACKLOG.md`) are the canonical agent work queue                                                                          |
| [0007](0007-agent-quality-gate-and-merge-oracle.md)         | Transitional local gate + retained two-projection PR all-clear and Codex approval                                                            |
| [0008](0008-mandatory-hazard-checklists.md)                 | Cross-layer/stateful changes must run the dedicated PR checklists before review                                                              |
| [0009](0009-supply-chain-hardening.md)                      | Supply-chain posture: release-age gate, lockfile-lint, SHA-pinned Actions                                                                    |
| [0010](0010-required-checks-no-paths-filters.md)            | Required CI checks carry no `paths:` filters; only advisory jobs may                                                                         |
| [0033](0033-adr-process-and-gate.md)                        | ADRs record architectural decisions, enforced by a reminder gate                                                                             |
| [0036](0036-sentry-triage-pipeline.md)                      | Archived: Sentry triage/autofix as a staged GitHub Actions pipeline + GH-Issue queue                                                         |
| [0038](0038-sentry-central-plane-verdict-projection.md)     | Archived: central Sentry triage plane; verdicts projected into owning repos                                                                  |
| [0040](0040-bounded-documentation-garden-queue.md)          | Weekly bounded documentation packets enter one serialized GitHub Issue queue                                                                 |
| [0041](0041-offline-documentation-navigation-evaluation.md) | Fresh-agent documentation navigation is evaluated offline with deterministic scoring                                                         |
| [0056](0056-agent-mcp-credential-broker.md)                 | Archived: an untrusted agent's MCP credentials sit behind a loopback broker                                                                  |
| [0059](0059-repo-owned-file-size-watchlist-scheduler.md)    | Monthly lint-aware file-size drift enters one repository-owned issue route                                                                   |
| [0062](0062-sentry-suites-self-run-gate.md)                 | Archived: an unconditional gate job runs the Sentry suites and proves they asserted                                                          |
| [0064](0064-scripts-module-directories.md)                  | `scripts/` may use module subdirectories; basenames and pinned paths constrain moves                                                         |
| [0065](0065-scripts-file-size-watchlist-scope.md)           | `scripts/` sits inside the file-size watchlist, with named-mechanism exemptions                                                              |
| [0066](0066-coderabbit-replaces-bugbot-third-reviewer.md)   | CodeRabbit replaces Cursor BugBot as the third advisory PR reviewer                                                                          |
| [0068](0068-sentry-fixture-authoring-policy.md)             | Archived: adversarial fixtures authored to scan clean; both enforcers deleted                                                                |
| [0069](0069-gate-routing-table-as-data.md)                  | The gate's routing table is data, compiled by the repo's own bash-`case` translator                                                          |
| [0070](0070-sentry-requeue-settlement-sentinel.md)          | Archived: the archive's terminal label is withheld from the re-queue's shed                                                                  |
| [0072](0072-md-only-docs-checks-job.md)                     | The Markdown globs route to a small `docs-checks` job; some Markdown runs both jobs                                                          |
| [0073](0073-guardrail-prose-pinned-in-ci.md)                | Normative guardrail sentences are pinned in CI; script digests deliberately are not                                                          |
| [0075](0075-pr-merge.md)                                    | Archived: local operator merge wrapper                                                                                                       |
| [0076](0076-fair-quality-gate-coordinator.md)               | Fair weighted coordination replaces machine-wide full-run gate exclusion                                                                     |
| [0077](0077-operator-triggered-backlog-sweep.md)            | Archived: operator-started backlog sweeps with isolated workers; retired 2026-11-16                                                          |
| [0078](0078-staged-verification-redesign.md)                | Staged existing-CI replacement of the mandatory local gate                                                                                   |
| [0079](0079-sealed-exact-file-patch-secret-suppression.md)  | Archived: sealed exact-file-patch secret suppression for autoreview                                                                          |
| [0080](0080-merge-base-freshness-stamp.md)                  | The gate's freshness stamp binds the merge-base, with tip binding kept where read                                                            |
| [0081](0081-narrow-dependabot-auto-merge-exception.md)      | One narrow Dependabot group can auto-merge through a two-stage trust boundary                                                                |
| [0082](0082-persistent-issue-board-mutation-mutex.md)       | One persistent compare-and-swap Git ref serializes issue-board helper mutations                                                              |
| [0083](0083-non-ledger-review-eval-experiments.md)          | Review-skill experiments use a separate staged non-ledger lane                                                                               |
| [0084](0084-github-ui-operator-merge.md)                    | Use GitHub for ordinary pull request merges                                                                                                  |
| [0085](0085-review-eval-cli-versions-bind-the-cell.md)      | Provider CLI versions bind the review-eval cell, not the plan                                                                                |
| [0086](0086-review-eval-lane-any-grid-multi-draw.md)        | The experiment lane runs any grid at N draws and decides on paired evidence                                                                  |
| [0087](0087-autoreview-removal-thin-two-model-review.md)    | Remove the autoreview machinery; keep a thin two-model closeout review                                                                       |
| [0088](0088-temporary-m6-canary-collection.md)              | Collect temporary M6 canary evidence after CI without per-PR operator requests                                                               |
| [0089](0089-review-eval-canonical-matrix-pr-groups.md)      | The canonical review-eval matrix runs PR groups concurrently                                                                                 |
| [0090](0090-canonical-eval-matrix-freshness-floor.md)       | Canonical full run drops to 27 cells; repeat draws live in the experiment lane                                                               |
| [0091](0091-promote-needs-replay-corroboration.md)          | A PROMOTE re-anchors only when `replay` corroborates the `pipeline` gain                                                                     |
| [0092](0092-dependabot-npm-version-updates.md)              | Dependabot batches npm version updates into every-second-Monday groups; npm stays operator-merged                                            |
| [0093](0093-opt-in-native-stacked-pull-requests.md)         | Native stacks use separate diff and protection bases through an opt-in pilot                                                                 |
| [0094](0094-grid-waiver.md)                                 | The control-drift waiver asks control for its share of the flips, not the headline's                                                         |
| [0096](0096-finder-probe-non-ledger-kind.md)                | Non-ledger finder probes run in the canonical runner, narrowing ADR 0083                                                                     |
| [0099](0099-retire-duplicate-bundle-size-workflow.md)       | Retire the duplicate bundle-size advisory workflow; required `ui-static` keeps it                                                            |
| [0100](0100-monthly-ci-reliability-report.md)               | Monthly CI reliability report is an issue-only scheduler                                                                                     |
| [0101](0101-legacy-gate-retirement.md)                      | Retire the legacy local gate after accepted M6 evaluation; preserve retained CI and shared safeguards                                        |
| [0102](0102-github-hosted-runners-only.md)                  | GitHub-hosted runners only; a frozen allow-list blocks other labels                                                                          |
| [0104](0104-non-strict-required-status-checks.md)           | `main` no longer requires a PR to be caught up once aggregate strictness confirms off; checks must be green and a real conflict still blocks |
| [0106](0106-sentry-triage-moves-to-operator-skills.md)      | Sentry triage and autofix move from a CI pipeline to operator-run skills                                                                     |
| [0107](0107-enforced-shell-size-limits.md)                  | Shell files and functions are enforced at 500/50 lines with a closed, shrinking baseline                                                     |
| [0108](0108-sealed-orchestrator-source-set.md)              | Every run-eval shell module joins the sealed orchestrator source set                                                                         |
| [0110](0110-paired-review-evaluation-v2.md)                 | Paired review evaluation separates reviewer execution from grading                                                                           |
| [0112](0112-retire-review-eval-freshness-workflow.md)       | The v1 review-skill evaluation has no scheduled freshness alarm                                                                              |
| [0115](0115-no-pnpm-store-cache-in-ci.md)                   | CI does not cache the pnpm store; installs start from an empty store                                                                         |

### shared-config

| ADR                                                  | Decision                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [0011](0011-shared-config-single-source-of-truth.md) | `shared-config` is the single source of truth for chain/token metadata                         |
| [0035](0035-config-public-npm-package.md)            | `shared-config` publishes as public `@mento-protocol/config`                                   |
| [0043](0043-peg-registry-service-local.md)           | The peg-monitor registry is service-local config referencing, never duplicating, shared-config |

### indexer-envio

| ADR                                                      | Decision                                                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [0012](0012-one-multichain-indexer.md)                   | One multichain indexer project; Ethereum reserve-yield shares the hosted deployment; sUSDS clause superseded by ADR 0071 |
| [0013](0013-vendored-shared-config-mirror.md)            | The indexer vendors a mirror of `shared-config` (it builds outside the workspace)                                        |
| [0014](0014-snapshot-entities-no-aggregate.md)           | Precompute snapshot/rollup entities; never rely on Hasura `_aggregate`                                                   |
| [0015](0015-abi-vendoring-and-address-drift-gate.md)     | Vendor ABIs from the contracts package; gate indexed config addresses on a drift check                                   |
| [0016](0016-effect-rpc-split-and-heal-stages.md)         | Split effects/RPC from handlers; decompose `upsertPool` into named effect-injected stages                                |
| [0017](0017-broker-denormalization-volume-dedup.md)      | Denormalize the v2 Broker swap path to de-duplicate VirtualPool-routed volume                                            |
| [0018](0018-indexer-observability-loki.md)               | Archived: envisioned Loki-backed indexer error-log alerting                                                              |
| [0052](0052-envio-logs-prometheus-grafana-alerting.md)   | Envio logs diagnose; Prometheus metrics and Grafana rules alert                                                          |
| [0034](0034-steth-wallet-daily-sampler.md)               | stETH actuals use a launch-aligned sub-daily wallet balance sampler; sUSDS clause superseded by ADR 0071                 |
| [0071](0071-susds-launch-aligned-daily-sampler.md)       | sUSDS actuals use a launch-aligned bounded daily sampler                                                                 |
| [0039](0039-multistrategy-pools-historical-fx-volume.md) | Pool strategies are many-to-many; same-currency swaps use historical FX crosses                                          |
| [0046](0046-event-sourced-oracle-freshness.md)           | Oracle freshness is reconstructed from persisted report events                                                           |
| [0074](0074-trove-ledger-parallel-append-only-entity.md) | Trove history is a parallel append-only `TroveLedgerEvent`, not a widened `TroveOperationEvent`                          |
| [0103](0103-virtualpool-broker-trading-limits.md)        | VirtualPool trading limits are a separate entity fed by block-pinned, wrapped-exchange Broker state reads                |
| [0105](0105-replayed-events-are-handler-layer-no-ops.md) | Replayed SortedOracles events are handler-layer no-ops; the pure transitions stay fail-closed                            |

### ui-dashboard

| ADR                                                      | Decision                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [0019](0019-vercel-path-aware-deploys.md)                | Dashboard deploys on Vercel Git integration with a path-aware skip script             |
| [0020](0020-swr-polling-read-model.md)                   | Archived: original SWR polling + bounded snapshot composition decision                |
| [0021](0021-dashboard-state-upstash-blob.md)             | Dashboard state lives in Upstash Redis with Vercel Blob backups, not a DB             |
| [0022](0022-authjs-google-shared-preview-secrets.md)     | Auth.js + Google; preview shares prod auth secrets behind SSO and Git fork protection |
| [0023](0023-es2017-no-polyfill.md)                       | Transpile to ES2017; pin the browser floor and block named API hazards                |
| [0024](0024-plotly-basic-dist-bundle-budgets.md)         | Plotly.js `basic-dist-min` + enforced bundle-size budgets                             |
| [0025](0025-fixture-browser-tests-react-doctor.md)       | Fixture-driven browser tests + visual snapshots + a react-doctor score gate           |
| [0037](0037-dashboard-graphql-zod-mini.md)               | Native GraphQL transport + Zod Mini for browser-reachable validation                  |
| [0039](0039-multistrategy-pools-historical-fx-volume.md) | Pool detail renders every active strategy from the indexed many-to-many registry      |
| [0051](0051-dashboard-volume-scale-bounds.md)            | Dashboard volume composition has per-chain and total re-review bounds                 |
| [0063](0063-dashboard-grafana-history-read-access.md)    | Peg history reads Grafana Cloud through a dedicated read-only token                   |

### aegis

| ADR                                     | Decision                                                                |
| --------------------------------------- | ----------------------------------------------------------------------- |
| [0026](0026-aegis-nestjs-app-engine.md) | Aegis is a NestJS App Engine service polling view calls into Prometheus |

### metrics-bridge

| ADR                                                           | Decision                                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [0027](0027-metrics-bridge-hasura-to-prometheus.md)           | A Hasura→Prometheus bridge exists so v3 DB data can drive Grafana alerts        |
| [0039](0039-multistrategy-pools-historical-fx-volume.md)      | Pool blockage requires every active indexed strategy to be confirmed blocked    |
| [0042](0042-metrics-bridge-external-price-poller.md)          | The bridge hosts an isolated external market-price peg-polling lifecycle        |
| [0043](0043-peg-registry-service-local.md)                    | The peg-monitor registry is service-local config, not published shared-config   |
| [0045](0045-peg-paging-semantics.md)                          | Peg paging measures executable sell price; the deep venue pages alone           |
| [0048](0048-private-gcs-peg-policy-artifact.md)               | Archived: private GCS artifact with superseded dedicated-project hosting        |
| [0049](0049-peg-decision-package-read-model.md)               | Peg decisions use a bounded Metrics Bridge read model                           |
| [0052](0052-envio-logs-prometheus-grafana-alerting.md)        | Envio logs diagnose; Prometheus metrics and Grafana rules alert                 |
| [0054](0054-same-project-peg-policy-artifact.md)              | Peg policy stays private and generation-pinned in the monitoring project        |
| [0055](0055-peg-policy-bucket-controller-recovery.md)         | Peg bucket IAM reconciliation uses a narrow controller and bounded recovery     |
| [0057](0057-peg-observation-advancement.md)                   | Repeated provider observations retain bounded health, never sample authority    |
| [0058](0058-metrics-bridge-dedicated-cloud-build-executor.md) | Metrics Bridge uses a dedicated Cloud Build executor                            |
| [0095](0095-isolated-bridge-transfer-observations.md)         | Bridge transfers publish only complete bounded observations in an isolated loop |
| [0113](0113-peg-critical-tier-posts-without-paging.md)        | Critical-tier peg alerts post to `#alerts-peg` without paging                   |

### terraform / infra

| ADR                                                           | Decision                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [0028](0028-terraform-stack-registry.md)                      | Terraform ownership is a registry (`terraform.stacks.json`) with roots split by cadence                            |
| [0029](0029-ci-apply-production-infra-gate.md)                | Infra applies on merge to `main` behind the `production-infra` environment gate                                    |
| [0030](0030-iac-before-cli-secrets.md)                        | All secrets are managed by IaC; agents never touch them with CLI commands                                          |
| [0044](0044-peg-thresholds-gated-rules-plane.md)              | Peg alert thresholds stay in the gated alerts-rules plane, read from one JSON                                      |
| [0045](0045-peg-paging-semantics.md)                          | Peg paging measures executable sell price; the deep venue pages alone                                              |
| [0047](0047-separated-terraform-ci-identities.md)             | Routine deploy, PR plan, trusted-main refresh, Peg publication plan, and production apply use separate identities  |
| [0048](0048-private-gcs-peg-policy-artifact.md)               | Archived: private GCS artifact with superseded dedicated-project hosting                                           |
| [0050](0050-environment-scoped-pipeline-secrets.md)           | Pipeline secrets are gated by a Terraform-managed, main-only GitHub Environment                                    |
| [0053](0053-explicit-deployment-source-staging.md)            | Routine Cloud Build and App Engine deploys use explicit, bucket-scoped source staging                              |
| [0054](0054-same-project-peg-policy-artifact.md)              | Peg policy stays private and generation-pinned in the monitoring project                                           |
| [0055](0055-peg-policy-bucket-controller-recovery.md)         | Peg bucket IAM reconciliation uses a narrow controller and bounded recovery                                        |
| [0057](0057-peg-observation-advancement.md)                   | Repeated provider observations retain bounded health, never sample authority                                       |
| [0058](0058-metrics-bridge-dedicated-cloud-build-executor.md) | Metrics Bridge uses a dedicated Cloud Build executor                                                               |
| [0060](0060-upstash-management-key-bootstrap.md)              | Upstash management API keys use a human-owned bootstrap integration                                                |
| [0061](0061-exact-plan-guard-for-manual-platform-applies.md)  | Manual platform applies check and consume one private exact plan                                                   |
| [0063](0063-dashboard-grafana-history-read-access.md)         | The platform stack mints read-only Grafana identities and tokens: the dashboard's, and Hardin's via Secret Manager |
| [0067](0067-depletion-alerts.md)                              | Archived: depletion paging                                                                                         |
| [0097](0097-recovery.md)                                      | Bounded pool-page recovery                                                                                         |
| [0109](0109-pool-liquidity-event-delivery.md)                 | Pool LP withdrawals use receipt proof and event-keyed at-least-once delivery                                       |
| [0111](0111-openslo-definitions-without-generated-rules.md)   | SLOs are OpenSLO definitions with no generated alert rules                                                         |
| [0113](0113-peg-critical-tier-posts-without-paging.md)        | Critical-tier peg alerts post to `#alerts-peg` without paging                                                      |

### governance-watchdog

| ADR                                                 | Decision                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------ |
| [0031](0031-governance-watchdog-standalone-root.md) | governance-watchdog deploys as a standalone source root in its own GCP project |

### integration-probes

| ADR                                           | Decision                                                            |
| --------------------------------------------- | ------------------------------------------------------------------- |
| [0032](0032-integration-probes-quote-only.md) | Integration probes are quote-only, evidence-gated, and TTL-degraded |

## Not yet recorded / needs verification

These are candidate decisions left out of the first pass — record them if they
prove load-bearing, or delete this note when it goes stale:

- **CDP / Liquity-v2 fork monitoring model** (silent `BoldDebtUpdated`,
  rebalance/redemption conflation) — currently captured in indexer notes and
  memory; may deserve its own ADR once the v2-fork monitoring surface stabilizes.
- **Aegis single-fallback RPC posture** (no breaker, no backoff) — documented in
  [`aegis/AGENTS.md`](../../aegis/AGENTS.md); left as package rule, not an ADR.
- **Weekend FX-calendar KPI conventions** (7d/WoW over 24h) — a product/data
  convention in `shared-config` `fx-calendar.json`; borderline for ADR status.
