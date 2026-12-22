---
title: Deployment Guide
status: active
owner: eng
canonical: true
last_verified: 2026-08-26
doc_type: runbook
scope: repo-wide
review_interval_days: 90
garden_lane: operator-runbooks
---

# Deployment Guide

## Architecture

This guide covers the two user-facing data surfaces that deploy independently:

- **Indexer** (`indexer-envio/`) → Envio Hosted Service
- **Dashboard** (`ui-dashboard/`) → Vercel (`monitoring-dashboard` project)

The repo also deploys Metrics Bridge, Aegis, alerting infrastructure,
integration probes, and Governance Watchdog. Use
[`terraform.stacks.json`](../terraform.stacks.json),
[`docs/terraform.md`](./terraform.md), and each package's `AGENTS.md` or README
for those owning workflows; do not infer their deployment policy from this
indexer/dashboard runbook.

---

## Indexer Deployment (Envio Hosted)

### Deploy Branch

The prod multichain indexer is driven by a single deploy branch that Envio watches:

| Networks               | Deploy Branch | Config File                      | Envio Project                  |
| ---------------------- | ------------- | -------------------------------- | ------------------------------ |
| Celo + Monad + Polygon | `envio`       | `config.multichain.mainnet.yaml` | `mento-protocol/mento` (Envio) |

### Endpoint URL

The indexer has a static production endpoint; the hash does not change on
redeployment:

```text
https://indexer.hyperindex.xyz/2f3dd15/v1/graphql
```

### Deployment Workflow

**Redeploy the prod indexer:**

```bash
# Push the guarded current HEAD to the envio branch (triggers Envio redeploy)
COMMIT=$(git rev-parse HEAD)
pnpm deploy:indexer
```

Then wait for the deployment to catch up and promote it:

```bash
pnpm deploy:indexer:status "$COMMIT" --watch --compact
pnpm deploy:indexer:logs "$COMMIT" --build
pnpm deploy:indexer:logs "$COMMIT" --errors-only --since 2h
pnpm deploy:indexer:perf "$COMMIT"
pnpm deploy:indexer:verify "$COMMIT"
pnpm deploy:indexer:promote "$COMMIT"
# After the full five-minute propagation window:
pnpm deploy:indexer:verify "$COMMIT" --prod
```

Promotion authority depends on the request. For a monitor-only or babysit
request, wait until every chain is caught up, run
`pnpm deploy:indexer:verify "$COMMIT"`, then stop until the user explicitly
approves the guarded `/deploy-indexer` continuation; do not offer the bare
promote wrapper as monitor closeout. For a pre-merge feature-branch preload,
`/deploy-indexer --no-promote` stops after sync. After merge,
`/deploy-indexer --resume-preload "$COMMIT"` first requires the preloaded
`indexer-envio/` tree to match freshly fetched protected `main` from the
canonical `mento-protocol/monitoring-monorepo` remote, then reconfirms sync and
runs the complete verify, prior-prod capture, promote, propagation-wait, and
UI-verification path. Do not infer promotion approval from a request to
monitor, preload, or report readiness; an explicitly authorized end-to-end
production deploy is a separate case.

### Deployment Cleanup Inventory

Before deleting an Envio deployment to free a slot, list every live deployment.
Record its exact id, resolved commit when available, production status, creation
time, per-chain sync state, canonical `main` or `envio` reachability, and role.
Use target, current production, rollback candidate, obsolete non-prod, or
unknown as the role. Record the subtype and deletion reason separately for an
obsolete non-prod deployment. Envio registry data does not prove who triggered
a deployment or which branch created it. Attribute either only from matching
GitHub evidence.

Before the initial classification, verify that `origin` is the canonical
`mento-protocol/monitoring-monorepo` remote and refresh both reachability refs:

```bash
git fetch origin \
  "refs/heads/main:refs/remotes/origin/main" \
  "+refs/heads/envio:refs/remotes/origin/envio"
```

The forced `envio` refspec is required because the deploy workflow
force-updates that branch. Stop if `origin` is not canonical or either ref
cannot refresh. Use the freshly fetched refs for classification.

Retain the current production deployment, the active target, each known-good
rollback candidate, and every deployment with unresolved provenance. Group the
remaining obsolete non-prod deployments. Ask once for approval to delete one
exact bounded set, with the id, classification, and deletion reason for each
deployment.
Immediately before starting the approved deletion batch, repeat the two-ref
canonical fetch, then re-fetch the full registry and the status of every live
deployment. Reclassify every deployment. Stop without deleting if either ref
cannot refresh. Stop and request new approval if any change affects an id,
production status, classification-relevant sync state, reachability, role, or
retained set. During the batch, repeat this full canonical-ref, registry, and
status check before each later deletion. Treat the absence of ids already
deleted in this batch as the only expected inventory change. Stop and request
new approval for any other difference. Delete only the remaining exact approved
ids while the fresh state matches the expected batch state.

### Force Retrigger Without Code Changes

If Envio gets stuck or you need to retrigger without a code change:

```bash
# A fresh SHA is required because pushing an unchanged ref emits no webhook.
git commit --allow-empty -m "chore: retrigger envio deploy"
pnpm deploy:indexer --yes
```

### After Redeployment Checklist

1. Wait for the deployed commit to register and catch up to the chain head (`pnpm deploy:indexer:status "$COMMIT" --watch --compact` for low-noise agent output, `pnpm deploy:indexer:status "$COMMIT" --watch` for the full terminal table, or [envio.dev/app](https://envio.dev/app)). For a long sync, compare timestamped status samples. Report each chain's processed height, head height, remaining gap, net gap-closure rate, rough gap ETA, and whether fetch or processing is behind. Treat a zero gap as a gap ETA of zero for that sample. It does not establish sync completion. A stable or growing positive gap on an incomplete chain blocks completion and makes the overall gap ETA unknown. Otherwise, report the incomplete chain with the largest credible gap ETA as the limiting chain. When no incomplete chain has a positive gap, report an overall gap ETA of zero. Continue waiting until every chain has a non-empty `timestamp_caught_up_to_head_or_endblock`; the status wrapper's terminal `caught_up` state uses the same signal. Send short updates at the runtime's required cadence and this full quantitative summary at least every five minutes. Compare against a prior successful production run only when recorded evidence exists for the same chain and comparable configuration.
2. Inspect build logs and explicitly marked runtime errors with commit-scoped commands (`pnpm deploy:indexer:logs "$COMMIT" --build` and `pnpm deploy:indexer:logs "$COMMIT" --errors-only --since 2h`). Use `--level warn` separately when warnings are relevant; Envio can carry them as stdout records. Error-only inspection owns Envio's 100-record limit and fails closed when the page is full; narrow `--since` and retry until the result is complete.
3. Capture a combined status/metrics/log snapshot for comparison (`pnpm deploy:indexer:perf "$COMMIT"`).
4. Verify sync, metrics, endpoint resolution, core rows, sUSDS post-launch sampler progress/freshness, and fail-closed Polygon replay semantics (`pnpm deploy:indexer:verify "$COMMIT"`). The verifier reads `indexer-envio/schema.graphql` from the exact deployment commit. It uses `SusdsYieldLaunchBaseline` as the sUSDS sampler capability marker. When the marker exists, the verifier requires the exact immutable launch row and the daily snapshot probe. A target schema with `SusdsYieldSamplerProgress` must prove post-launch freshness from that heartbeat-only row, so a recent movement cannot hide a stalled sampler. An older schema without the progress entity can use the latest daily row only when the exact target `indexer-envio/src/handlers/susdsEvents.ts` is readable and has no event-time snapshot writer. A legacy rollback schema without the launch marker omits all sampler-only probes and checks. An unreadable or inconsistent target schema or legacy handler fails closed and retains all strict sampler requirements. The sUSDS sampler rejects a lag of 600 blocks or more and samples older than 24 hours. The baseline check prevents a recent legacy daily row from passing without the launch-aligned sampler on deployments that implement the baseline contract. The verifier also reads `indexer-envio/config/replay-integrity.json` from that exact commit, so a pre-invariant replay cannot pass merely because later rows look healthy. A caught-up status alone is only `SYNCED_PENDING_DATA_VERIFY`.
5. Capture the current production commit for rollback, then promote the same caught-up, semantically verified commit (`pnpm deploy:indexer:promote "$COMMIT"`) and confirm its `prod_status=prod`. The `deploy-indexer` skill owns the exact prefix-safe query and guarded rollback command.
6. Wait the full five-minute static-endpoint propagation window.
7. Verify that the promoted commit and its semantic data are available through the repo-configured static production endpoint (`pnpm deploy:indexer:verify "$COMMIT" --prod`). In `--prod` mode, the verifier probes `https://indexer.hyperindex.xyz/2f3dd15/v1/graphql` directly. It does not use registry endpoint metadata or resolve a per-deployment URL. It compares the static response's built-in per-chain `_meta.readyAt` and `startBlock` values with the target deployment status. This fails closed when the static route still serves the prior deployment, even when both deployments return the same custom rows. The built-in identity query also works for a legacy rollback schema. This check is separate from the pre-promotion candidate check.
8. Trigger a Vercel redeploy only if dashboard code or GraphQL fields changed and the dashboard has not already deployed from `main`. Wait for that deployment before the application checks.
9. For an sUSDS sampler or reserve-yield change, use an authorized same-origin browser session to fetch `/api/reserve-yield?closeout=<short-commit>` with `cache: "no-store"`. The query value marks the target in browser and network logs and gives it a distinct shared HTTP cache key; the route does not read it. Always require HTTP 200, `earnedYieldError: null`, `susdsYieldSignalUnavailable: false`, `reserveCurrentHoldingsClassificationFailed: false`, a boolean `susdsSnapshotSourceRequired`, and `hasUnindexedSusdsHolding: false`. Treat `susdsSnapshotSourceRequired: true` as current sUSDS exposure that exists or cannot be ruled out. A positive finite sUSDS holding must not pair with `susdsSnapshotSourceRequired: false`. If the current source signal is true or a nonzero historical sUSDS earned signal exists, require finite `susdsEarnedYieldUsd` and a valid `susdsEarnedYieldAsOf`. Do not use aggregate `earnedYieldAsOf` for this proof because stETH can supply it independently. If the current source signal is true, also require an sUSDS holding with finite `earnedYieldUsd`; this requirement fails closed when malformed sUSDS exposure produces no usable holding. A clean state without either signal may return `susdsEarnedYieldUsd: null` or finite zero and does not require an sUSDS holding or `susdsEarnedYieldAsOf`.
10. Verify monitoring.mento.org in the browser, including the affected pages and console errors. For an sUSDS sampler change with a true current source signal or a nonzero historical signal, verify `/revenue` shows sUSDS actuals without pending, unavailable, or stale labels. In a clean state without either signal, verify that absent sUSDS history does not add one of those labels; do not require a current sUSDS actual. A bare successful promote is not rollout closeout.

Reserve-yield actuals deploy through the primary `mento` Envio project. The
Ethereum sUSDS handlers in `config.multichain.mainnet.yaml` use sparse token
events plus a launch-aligned 600-block daily sampler. Events refresh the current
daily row, while the sampler alone advances its progress row. stETH uses a
launch-aligned sub-daily wallet balance sampler. The historical every-block
sUSDS heartbeat is not part of the hosted path.

To check whether Envio's persistent effect cache is active for a deployment:

```bash
pnpm deploy:indexer:info <commit>
```

`cacheEnabled: true` here means that specific deployment restored from an Envio
cache. A project can still have indexer-level cache enabled while an older
deployment reports `cacheEnabled: false` because it was created before a cache
artifact was active. The current CLI settings command does not expose the
indexer-level cache toggle or cache-artifact selection; use the Envio dashboard
cache settings, or Envio support if the dashboard is unavailable.

### Rollback a Bad Promotion

If a promoted deployment turns out bad (schema-breaking change, handler crash
on a real block), roll the static production endpoint back to the last-good
commit:

1. Find the last-good SHA. List Envio's live deployments - the `prod` row is
   what is serving right now:

   ```bash
   pnpm --silent exec envio-cloud indexer get mento mento-protocol -o json \
     | jq -r '.data.deployments[] | [.commit_hash, (.prod_status // "-"), .created_time] | @tsv'
   ```

   The rollback script also fetches `origin/envio` and refuses slow rollbacks to
   commits outside that deploy-branch history.

2. Preview the plan with `--dry-run`:

   ```bash
   pnpm deploy:indexer:rollback <last-good-sha> --dry-run
   ```

   - **Fast path** - the last-good deployment is still one of Envio's live
     deployments: the script re-promotes it directly. No resync; takes seconds.
   - **Slow path** - the deployment was pruned: the script requires the
     last-good SHA to be in `origin/envio` history, refuses to push while Envio
     already has 3 live deployments, then force-pushes the last-good SHA to the
     `envio` branch and prints the resync-then-promote checklist. Budget
     10-30+ minutes for the from-genesis resync. If Envio is at capacity, apply
     [Deployment Cleanup Inventory](#deployment-cleanup-inventory) before
     deleting an approved non-prod deployment
     ([envio.dev/app](https://envio.dev/app/mento-protocol/mento)).

3. Verify the rollback target before it goes back to production. Every
   re-promote needs a passing candidate verify on the target SHA, the fast path
   included; a check takes minutes, a bad promote is an outage.
   - **Fast path** - verify the still-registered target, then roll back only
     if the verify passes. The rollback script does not run this check itself.

     ```bash
     git fetch origin main envio
     pnpm deploy:indexer:verify <last-good-sha>
     pnpm deploy:indexer:rollback <last-good-sha>
     ```

     The verifier reads the target's schema and replay config from Git, so the
     commit must exist in your clone. If `git rev-parse <last-good-sha>` still
     fails after the fetch, fetch the full SHA: `git fetch origin <full-sha>`.
     If the verify fails, do not promote that target: pick an earlier
     last-good SHA from step 1 or escalate.

   - **Slow path** - the pruned deployment has nothing to verify yet. Repeat
     the `--dry-run` right before the rollback; if it now reports the fast path,
     follow the fast path. Otherwise run
     `pnpm deploy:indexer:rollback <last-good-sha>` and follow the printed
     checklist: the verify runs after the resync, before its promote step.

4. Wait the full five-minute propagation window. Run
   `pnpm deploy:indexer:verify <last-good-sha> --prod`, then verify the affected
   production API, dashboard page, and browser console.

5. Roll forward later through `/deploy-indexer` for the fixed SHA. It runs the
   candidate verify before promoting; do not use the bare promote command as a
   shortcut.

---

## GCP service deployment source staging

The platform stack owns two explicit source buckets for routine deploys:

- Cloud Build uploads use
  `gs://mento-monitoring-cloud-build-source/<service>`;
- App Engine uploads use `gs://mento-monitoring-app-engine-source`.

The Metrics Bridge workflow, `pnpm bridge:deploy` and the self-hosted indexer's
`scripts/deploy/deploy-selfhost-image.sh` pass `--gcs-source-staging-dir`.
`pnpm aegis:deploy` and the nested Alloy build pass `--bucket`; the guarded
`pnpm aegis:agent:deploy` wrapper stages its immutable snapshot in the Cloud
Build bucket. `pnpm tf:test` allows exactly six literal
checked-in `gcloud builds submit` / `gcloud app deploy` callsites and their
required source-staging flag/value. [ADR 0053](adr/0053-explicit-deployment-source-staging.md)
defines the supported static discovery syntax and its deliberate indirect and
dynamic proof limits.

The source-staging migration keeps both buckets and every deploy caller on
scoped IAM. Broad project-level Storage Admin, Storage Object Admin, and Service
Account User fallbacks stay removed. App Engine uploaders and the default
AppSpot service account receive Storage Admin only on the service-owned
`staging.mento-monitoring.appspot.com` bucket for version submission and App
Engine's internal deploy staging. [ADR 0053](adr/0053-explicit-deployment-source-staging.md)
records that permission split.

The Metrics Bridge builder foundation is applied, its effective IAM is
verified, `cloudbuild.yaml` pins both submit paths to it, and both route canaries
passed. The direct `pnpm bridge:deploy` path reconciles the builder,
direct-deployer IAM, and Peg-policy bucket IAM dependency, then verifies whether
Metrics Bridge already exists. It preserves an existing live revision and
creates the service only from a guarded no-refresh plan after both live and
state checks confirm its absence. If an interrupted first bootstrap left the
public binding out of Terraform state, a separate guarded no-refresh plan may
create only that binding. The deploy then verifies the live service and public
binding; tracked IAM drift or other service-shape drift requires a reviewed full
platform plan/apply. Its IAM bootstrap targets the two dedicated source-reader
instances, never their whole `for_each` collection, so a routine deploy cannot
apply a pending sibling removal.

[ADR 0058](adr/0058-metrics-bridge-dedicated-cloud-build-executor.md)'s
follow-up cleanup removes default Compute's direct Object Viewer binding from
`mento-monitoring-cloud-build-source`. After that cleanup merges, refresh clean
current `main` and inspect the full platform plan. The intended plan destroys
only
`google_storage_bucket_iam_member.cloud_build_source_executor_object_viewer["serviceAccount:80554359692-compute@developer.gserviceaccount.com"]`;
stop if it contains another change. Obtain explicit apply approval, apply, then
verify that the direct bucket binding is absent, both dedicated builders remain,
and the deployed Cloud Run revision and `/health` endpoint stay healthy.

This cleanup does not remove or make claims about default Compute's separate
project-level Editor role, which may still grant inherited Storage access.

The routine deployer and `gcp_dev_members` have Service Account User only on
the dedicated builder and runtime identity; neither may receive default-Compute
or project-wide Service Account User.

---

## Metrics Bridge Peg-Policy Bootstrap

`PEG_POLICY_URL` and `PEG_POLICY_AUTH_MODE` are paired raw runtime
configuration for the protected, versioned peg-policy artifact. The platform
Terraform stack owns both Cloud Run values when runtime activation is approved;
do not add or change them with an ad hoc
`gcloud run services update --set-env-vars` command. They remain absent only
while the source-controlled generation is `null`; the reviewed first activation
sets a concrete generation and attaches both values together.

The platform does not accept a policy URL or auth mode as an input. It commits
one `local.peg_policy_runtime_generation` literal in `terraform/peg-policy.tf`
and derives the exact private GCS JSON media URL plus
`PEG_POLICY_AUTH_MODE=gcp-metadata` from that one value. `null` is the only
dormant state before first activation. The current runtime attachment uses a
quoted positive decimal GCS generation within signed 64-bit range. Blank, zero,
leading-zero, non-numeric, over-range, mutable, or differently encoded inputs
fail the platform contract or plan.

After the separately reviewed protected publication finishes, retrieve its
provider-observed generation from the publication root:

```bash
terraform -chdir=alerts/peg-policy-publication output -raw peg_policy_generation
```

In a separate reviewed platform change, replace the current source literal
(`null` for first activation, the current quoted generation for a rollover) in
`terraform/peg-policy.tf` with that exact positive decimal output, for example
`peg_policy_runtime_generation = "1750000000000000"`. Do not pass it with
`-var`, set a Cloud Run environment value manually, or substitute the
publication URL. The platform code reconstructs the canonical URL. In the same
reviewed rollout, set `metrics_bridge_template_rollout_active = true` and
remove `template[0].revision` from `ignore_changes`. The plan must show both the
paired environment change and the old revision name clearing to `null`.
Provider 6.50 otherwise sends the retained old name with changed template
content, which Cloud Run rejects with HTTP 409 instead of minting a revision.
After the approved apply and runtime proof, use a separate stabilization change
to set the marker back to `false` and restore the revision ignore. That source
stabilization needs no apply. Pause unrelated full platform applies while the
marker is `true`.

The platform wrapper checks this source marker against the saved plan it will
apply. Stable mode rejects any known or unknown service-template change.
Rollout mode requires one known in-place template change, the old generated
revision name clearing to `null`, and no retained copy of that old name. This
catches tfvar-driven changes that a source-only review cannot see.

If the rollout apply or runtime proof fails, keep the marker `true` and the
revision ignore absent while inspecting the live revision and Terraform state.
Use a new reviewed plan either to complete the rollout or to roll back its
template change. Restore the steady-state marker and ignore only after the live
template matches the reviewed outcome.

### Runtime-pin rollback

Keep a failed runtime pinned; never set the generation back to `null`. Retrieve
the last known-good positive generation from the protected publication record
and select only one with recorded producer, API, and metrics proof. In a
reviewed platform change, replace the current quoted source literal with that
exact quoted generation, set `metrics_bridge_template_rollout_active = true`,
and remove the generated `template[0].revision` name from `ignore_changes`.
After the approved rollback apply and runtime proof, restore the marker to
`false` and the ignore in a separate stabilization change. Pause unrelated
full platform applies until that stabilization lands.

Run a clean current-main platform plan, review the literal, pinned URL, runtime
identity, paired environment, and new Cloud Run revision, then obtain explicit
approval for the platform apply. After the apply, verify the selected revision,
the runtime service account, producer policy acknowledgement, `/health` and
policy API responses, and the expected `mento_peg_policy_version`,
`mento_peg_source_healthy`, and `mento_peg_last_poll` metrics. Never unpin the
runtime or manually edit Cloud Run environment values during rollback.

The platform foundation places the policy and access logs in
`mento-monitoring`. The Metrics Bridge runtime and publisher identities also
live there, with direct bucket-scoped Viewer and Object Admin grants. The
org-Terraform service account normally reconciles both authoritative bucket
policies through the narrow `pegPolicyBucketController` binding. Its four
permissions cover bucket get and update plus IAM-policy get and set. The
protected org-Terraform Owner path and organization IAM admins remain audited
emergency exceptions. Do not retain a project-level controller grant or use
broad Storage Admin, Storage Object Admin, or Service Account User fallbacks.
An explicitly approved, time-bounded emergency controller bootstrap may be
used only until both bucket policies reconcile; remove it immediately, verify
its absence, and run a clean plan. That recovery and bootstrap removal are
complete. The first protected publication created
`mento-monitoring-peg-policy/peg-policy/current.json` generation
`1785276001213660`; its runtime attachment minted
`metrics-bridge-r-47264e8-30405040839`. The later protected publication created
generation `1786443055965590`. The approved runtime rollout attached that
active-only generation to Cloud Run revision `metrics-bridge-00196-6hg`.
Post-apply proof confirmed current producer and API packages, exactly one
policy-version metric, no legacy policy labels, and all 17 Peg Grafana rules
with health `ok`, unpaused, and Normal. The canonical recovery procedure is in
[`docs/terraform.md`](terraform.md) and
[ADR 0055](adr/0055-peg-policy-bucket-controller-recovery.md). Audit effective
readers, writers, and IAM administrators after future applies and before runtime
rollovers.

The manual `Peg Policy Publication` workflow writes each policy as a versioned
object. For a future publication, dispatch its `plan` operation from `main`,
inspect the read-only result, then dispatch `apply` and approve
`production-infra`. Copy only its generation-pinned output into the later
reviewed runtime-rollover change. The publication workflow does not set either
Cloud Run value or alter Grafana. Its WIF-facing plan identity is bound to that exact workflow and may
impersonate only the publication reader. That reader can view only the
Terraform state and policy buckets; the shared refresh identity cannot read
policy objects.

Production mode is `gcp-metadata`. The URL must use the exact GCS JSON download
host and path, a canonical percent-encoded object component, `alt=media`, and
an immutable pinned `generation`. `none` exists only for deliberate local or
test HTTPS artifacts and requires the code-only
`allowUnauthenticatedPolicy` option. Environment configuration cannot enable
it. Blank, malformed, missing, or mismatched pairs and token/fetch failures are
reported through the Peg loop's bounded error channel, preserve the last
accepted policy, and must not affect the primary Hasura polling loop or
`/health`.

Every policy version must end in `-<32 lowercase hex>` matching the first 32
characters of the SHA-256 digest over its canonical content without the
`version` field. Canonicalization recursively sorts object keys by Unicode code
point, preserves array order, and hashes the compact JSON encoding. The runtime
and repository checks reject stale or reused suffixes before the bridge
acknowledges the version.

On an active-version change, retain the exact active object from the current
base branch as `previous`. The integrity check compares repository history and
rejects an unrelated predecessor. After the producer acknowledges the new
active version, a later change may remove `previous` without changing `active`;
it may not reintroduce or mutate that predecessor in place. Complete that ACK
cleanup before another active rollover; CI and the runtime reject chained
rollovers while `previous` remains populated.

The metrics-bridge image contains its service-local `peg-registry.json`
identity/topology data at the compiled loader's expected path. It never bakes
`alerts/rules/peg-thresholds.json` into the image: page-affecting thresholds are
fetched from the gated runtime artifact under
[ADR 0044](adr/0044-peg-thresholds-gated-rules-plane.md). Its private,
generation-pinned GCS transport, project placement, and dormant activation
boundary are fixed by
[ADR 0054](adr/0054-same-project-peg-policy-artifact.md).

---

## Dashboard Deployment (Vercel)

**Vercel's native Git integration watches `main`** — every push that changes dashboard-affecting files triggers an automatic production deploy. Pushes that only touch unrelated directories (e.g. `terraform/`, `indexer-envio/`) are skipped by `ui-dashboard/scripts/vercel-ignore-build.sh`. PR preview deployments diff each push incrementally against that branch's previous preview deployment (falling back to the merge base with `origin/main` on a branch's first push). So a docs-only PR skips, and once a branch's dashboard change has been previewed, later non-dashboard commits on the same branch skip too instead of rebuilding the whole branch on every push.

`ui-dashboard/vercel.json` once suppressed deployments for `sentry-autofix/*`
through `git.deploymentEnabled` (issue #1452). Nothing creates that branch since
[ADR 0106](adr/0106-sentry-triage-moves-to-operator-skills.md) retired the
autofix leg, so issue #2486 removed the rule along with the CI-trust guards that
named the same namespace. It was never a trust boundary in any case: a
source-controlled deploy-eligibility rule is workflow hygiene, and branch code
can change it. Provider-owned deployment eligibility and protection are what
must reject untrusted code, and operators must not manually deploy
machine-authored branches. See [ADR 0019](adr/0019-vercel-path-aware-deploys.md).

The project is named `monitoring-dashboard` and lives at [monitoring.mento.org](https://monitoring.mento.org).

After a merged change that can affect dynamic route metadata or an Open Graph
image deploys, including a change to a route dependency, run the
[dynamic social-preview verification](notes/dashboard-verification.md#dynamic-social-preview-verification)
against the production origin. A successful Vercel deployment does not prove
that the production metadata, image, cache policy, or Slack unfurl is correct.

### Infrastructure (Terraform)

Terraform stack ownership is registered in [`terraform.stacks.json`](../terraform.stacks.json) and summarized in [`docs/terraform.md`](./terraform.md). The dashboard/platform stack lives in [`terraform/`](../terraform/). The team-level Vercel Blob store is managed through Vercel Storage and linked to the project outside Terraform. The platform stack covers:

- Vercel project creation and configuration (`root_directory`, Git integration)
- All Terraform-managed environment variables (Hasura URLs, Upstash Redis credentials, Grafana history read access)
- The read-only Grafana service accounts and tokens for the dashboard and for the Hardin SRE agent (`grafana-read-access.tf`; Hardin's token lands in Secret Manager, see [`notes/hardin-read-access.md`](notes/hardin-read-access.md)); alert rules, folders, and Grafana dashboards stay in `alerts/rules` and `aegis/terraform`
- Custom domain (`monitoring.mento.org`)
- Upstash Redis database (dashboard-managed labels, reports, intelligence, and
  integration state)
- Monitoring GCP project/APIs, Metrics Bridge Cloud Run shape, Aegis App Engine/Grafana Alloy bootstrap, and CI WIF/IAM

The path-aware Vercel ignore command lives in
[`ui-dashboard/vercel.json`](../ui-dashboard/vercel.json), not Terraform, so the
script can be reviewed and tested with dashboard changes.

**State is stored remotely** in GCS at `gs://mento-terraform-tfstate-6ed6/monitoring-monorepo/`. No local backup is needed — GCS is the source of truth and has object versioning enabled.

#### Terraform commands

```bash
pnpm tf list       # show all registered Terraform stacks
pnpm infra:init    # first time, or after provider changes
pnpm infra:plan    # preview changes
pnpm infra:apply -- -auto-approve # apply after explicit human approval
```

Platform plan/apply runs from a verified current-`main` snapshot. The wrapper
creates a private plan, checks the actual Metrics Bridge template change against
the selected stable or rollout mode, and applies that exact plan. It re-supplies
ephemeral inputs from the same private variable-file copies and deletes every
copy with the plan on exit.
The acknowledgement flag never authorizes an apply by itself; obtain explicit
human approval after reviewing `pnpm infra:plan`. That command deletes its
preflight plan. The later apply creates a fresh plan, checks it by machine, and
applies those checked bytes without another prompt; the human approval is not
an exact-plan review. See
[ADR 0061](adr/0061-exact-plan-guard-for-manual-platform-applies.md).

Protocol Grafana alerts and global Grafana routing use the separate
`alerts-rules` stack (`pnpm alerts:rules:plan`), which also owns the Aegis
service-health alert rules. Event-driven alert delivery uses `alerts-delivery`
(`pnpm alerts:infra:plan`). Aegis dashboards use `aegis` (`pnpm aegis:tf:plan`).

### Key Environment Variables

Most env vars are managed by Terraform (set for `production` and `preview` targets). Do not edit Terraform-managed vars manually in the Vercel dashboard. The Blob store identity variables are managed by the Vercel Blob store integration and should not be added to Terraform.

Agent rule: never create or rotate dashboard, workflow, or platform secrets with
manual CLI commands (`gh secret set`, `vercel env add`, `gcloud secrets versions
add`, etc.). Add or update the owning Terraform resource/integration instead,
document the source of truth here, and wait for a human-approved plan/apply.

| Variable                              | Source                   | Description                                                                |
| ------------------------------------- | ------------------------ | -------------------------------------------------------------------------- |
| `ENABLE_EXPERIMENTAL_COREPACK`        | Terraform resource       | Vercel Corepack opt-in so hosted builds honor pnpm 11                      |
| `NEXT_PUBLIC_HASURA_URL`              | `terraform.tfvars`       | Prod Envio endpoint (Ethereum reserve-yield + Celo + Monad + Polygon)      |
| `METRICS_BRIDGE_URL`                  | Terraform Cloud Run URI  | Server-only Metrics Bridge origin for the peg-monitoring proxy and OG card |
| `NEXT_PUBLIC_HASURA_URL_TESTNET`      | `terraform.tfvars`       | Optional Monad Testnet Envio endpoint                                      |
| `NEXT_PUBLIC_HASURA_URL_CELO_SEPOLIA` | `terraform.tfvars`       | Optional Celo Sepolia Envio endpoint                                       |
| `NEXT_PUBLIC_SHOW_TESTNET_NETWORKS`   | `terraform.tfvars`       | Optional `true` flag that exposes hosted testnet networks                  |
| `UPSTASH_REDIS_REST_URL`              | Terraform output         | Dashboard-managed Redis — auto-set from DB                                 |
| `UPSTASH_REDIS_REST_TOKEN`            | Terraform output         | Dashboard-managed Redis token — auto-set                                   |
| `GRAFANA_QUERY_URL`                   | `terraform.tfvars`       | Server-only Grafana Cloud origin for peg history and alert history         |
| `GRAFANA_QUERY_TOKEN`                 | Terraform output         | Server-only Grafana Viewer token — auto-set from the minted token          |
| `BLOB_STORE_ID`                       | Vercel store integration | Blob OIDC store id for backup and restore routes                           |
| `BLOB_WEBHOOK_PUBLIC_KEY`             | Vercel store integration | Blob OIDC public key for the connected store                               |

Terraform derives `METRICS_BRIDGE_URL` from
`google_cloud_run_v2_service.metrics_bridge.uri`. A human-approved platform
plan and apply own the Vercel environment update, and the dashboard deployment
workflow owns the deployment that consumes it. The checked-in resource alone
does not activate the proxy in production.

`GRAFANA_QUERY_TOKEN` is the Viewer-role service-account token the platform
stack mints in `terraform/grafana-read-access.tf`; the same apply pushes it to
Vercel. It is separate from the Admin token that provisions Grafana — never
paste the provisioning token here, and never rotate either one with a CLI or the
Grafana console.
[ADR 0063](adr/0063-dashboard-grafana-history-read-access.md) owns the boundary:
current-state peg evidence keeps coming from the Metrics Bridge decision
package, and only history reads use this credential.

Rotating it takes an apply **and** a redeploy, in that order:

1. Increment `grafana_dashboard_reader_token_rotation_counter` in the operator's
   gitignored `terraform/terraform.tfvars`.
2. Run the ordinary approved `pnpm infra:plan` → `pnpm infra:apply` path. The
   platform argument allowlist rejects `-replace`, so the counter is the only
   trigger. This revokes the old token and writes the new one to the project.
3. Redeploy the dashboard. Until a deployment is created after step 2, the
   running one still holds the revoked token and every history read fails — the
   same reason `auth_secret_prev` requires a redeploy on both ends of its
   window. Peg current state is unaffected; only the history endpoints degrade.

Skipping step 3 leaves history broken indefinitely, not until the next apply.

### Aggregator Integration Probes

The `/integrations` dashboard page reads the latest quote-only probe snapshot
from Upstash key `integration-probes:latest`. The scheduled
`.github/workflows/integration-probes.yml` workflow refreshes it daily and can
also be run manually with `workflow_dispatch`. `integration-probes:latest`
expires after 3 days so missed scheduled probes surface as stale/missing
dashboard data; dated history keys expire after 90 days. Chain statuses are
`pass` only when every active USDm hub-pair direction passes and `partial` when
at least one direction passes but full coverage is still missing. Snapshots also
carry a 30d public volume signal for each aggregator when a stable public source
is available; this signal is rendered as context on `/integrations` and does not
affect health status.

```bash
pnpm integrations:probe
pnpm integrations:probe --write-upstash
pnpm integrations:probe --adapter openocean,relay --chain 42220 --pair-limit 1 --output .tmp/integration-probe-smoke.json
```

`INTEGRATION_PROBES_HASURA_URL` can override `NEXT_PUBLIC_HASURA_URL` for pool
discovery. `LIFI_API_KEY` authenticates LI.FI/Jumper quote probes with the
`x-lifi-api-key` header so scheduled runs avoid public quote limits,
`FLYTRADE_API_KEY` authenticates the Fly.trade follow-up requests behind Monad
LI.FI routes with the `apikey` header against `api.magpiefi.xyz` (falling back
to the public `api.fly.trade` origin when unset),
`OPENOCEAN_API_KEY` enables the OpenOcean Pro endpoint for OpenOcean checks,
and `SQUID_INTEGRATOR_ID` identifies Mento's Squid quote probes through the
`x-integrator-id` header. Squid Celo probes also read Uniswap V3 pool balances
through `SQUID_CELO_RPC_URL` when set, defaulting to Forno, to size discovery
amounts after the default quote. These are managed by the platform Terraform stack
from `lifi_api_key`, `flytrade_api_key`, `openocean_api_key`, and
`squid_integrator_id`. The same
platform stack mirrors
`INTEGRATION_PROBES_HASURA_URL`, `UPSTASH_REDIS_REST_URL`, and
`UPSTASH_REDIS_REST_TOKEN` into repo-level GitHub Actions secrets so scheduled
writers use the same Terraform-owned runtime as the dashboard. Adapter
credentials are optional at the stack level; missing keys render as `needs_key`
instead of failing the chain check.

LI.FI/Jumper checks start with the default nominal quote and then try
route-discovery variants with current LI.FI OpenOcean exchange filters and
larger stable-unit amounts. This catches integrations that can route through
Mento v3 even when small default swaps prefer cheaper non-Mento venues. A
discovered route still passes only when the response contains Routerv300 or
registered pool/VirtualPool address evidence. LI.FI quote attempts are capped
at 180 per scheduled run, and repeated request/HTTP errors are capped at two
attempts per route, so discovery cannot exhaust the API quota or starve the
scheduled writer before it publishes degraded results.
Budgeted adapters run pair probes serially so downstream evidence follow-ups
cannot be starved by other in-flight pair probes.

Monad LI.FI/Jumper routes can use Fly as the downstream provider. When LI.FI
returns `tool: "fly"`, the probe follows Fly's quote and distributions APIs and
uses only registered Mento v3 pool-address evidence from the Fly distributions
response as a pass. Celo LI.FI/Jumper probes stay on LI.FI response evidence;
they do not borrow Fly evidence for a chain where LI.FI has not exposed Fly.

### Address Book & Backup Cron

The dashboard includes a private address book at `/address-book` for labeling
wallet addresses with company or entity names. Labels, forensic reports, and
managed address/entity intelligence records live in the same Upstash instance.

A daily cron job at `03:00 UTC` (defined in `ui-dashboard/vercel.json`) backs up
seven managed hashes: labels, reports, and five intelligence hashes. It writes a
private v2 manifest plus one Vercel Blob per hash. Legacy v1 monolithic snapshots
remain restore-only. The user-facing `/api/address-labels/export` and
`/api/address-labels/import` routes use the separate `addresses` + `reports`
shape; they are not the v2 Blob format. This is not a whole-Redis backup:
Minipay sync state and TTL integration-probe snapshots remain outside it.

Backup and restore use Vercel Blob OIDC through the project-linked
`address-labels` store; do not configure a static `BLOB_READ_WRITE_TOKEN`. To
restore a private backup, call
`POST /api/address-labels/restore?pathname=<manifest-pathname>` with either a
workspace session or the `CRON_SECRET` bearer credential. The server-side
restore preserves trusted report provenance metadata. The team-level Blob store
survives project recreation.

### Security Posture — Preview Deployments

Preview deployments receive the **same** `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, and `AUTH_SECRET` values as production. This is required by the Auth.js `redirectProxyUrl` flow (see [`terraform/dashboard.tf`](../terraform/dashboard.tf) auth block for the full rationale): Google OAuth callbacks land on the prod domain, and the signed state JWE must verify against the same `AUTH_SECRET` on both ends.

To make this safe, these controls must hold:

1. **Vercel SSO Deployment Protection** covers all previews and production
   deployment URLs. The protected Lighthouse path uses the project-scoped
   automation-bypass secret managed by Terraform.
2. **Git fork protection** prevents fork PRs from producing preview deployments.

These two are the whole trust boundary. `ui-dashboard/vercel.json` carries no
branch deploy-eligibility rule: the `sentry-autofix/*` entry that used to sit
there was branch-controlled defense in depth, never one of these controls, and
issue #2486 removed it once nothing could create that branch.

If SSO or fork protection is loosened, or another untrusted branch class becomes
deployment-eligible, treat all three shared secrets as exposed:

- Rotate `AUTH_GOOGLE_SECRET` in GCP (OAuth consent screen) and update `terraform/terraform.tfvars`.
- Regenerate `AUTH_SECRET` (`openssl rand -base64 32`), update `terraform/terraform.tfvars`.
- Either split secrets across environments (requires reworking preview auth — different OAuth client + domain-local state, not redirectProxyUrl), or drop app-level auth from preview entirely (see commit `74e533f` for the prior bypass pattern that relied solely on Deployment Protection).

`CRON_SECRET` is scoped to production only — previews cannot forge Bearer auth against the prod `/api/address-labels/backup` endpoint even if the preview build is compromised.

---

## Initial Setup (Terraform)

Run this once when setting up from scratch or recreating the Vercel project.

### Prerequisites

- [Terraform](https://developer.hashicorp.com/terraform/install) ≥ 1.7
- [Google Cloud SDK](https://cloud.google.com/sdk/docs/install) — authenticated with ADC (`gcloud auth application-default login`). Your account needs `storage.objects.get`, `storage.objects.create`, and `storage.objects.list` on the `mento-terraform-tfstate-6ed6` GCS bucket (role: `roles/storage.objectUser` on the bucket, or broader project-level `roles/storage.admin`)
- [Vercel CLI](https://vercel.com/docs/cli) (for blob store creation)
- Vercel API token (create at [vercel.com/account/tokens](https://vercel.com/account/tokens))
- Upstash account + Terraform bootstrap key. An authorized human creates and
  rotates this console-owned provider credential under
  [ADR 0060](adr/0060-upstash-management-key-bootstrap.md); agents never perform
  the console mutation.

### Steps

**1. Provision the Blob store (one-time — not manageable via Terraform)**

```bash
vercel blob create-store address-labels --scope mentolabs
```

Connect the store to `monitoring-dashboard` in the Vercel dashboard and use the Blob **Upgrade to OIDC** flow if the store was created before OIDC. The integration sets `BLOB_STORE_ID` and `BLOB_WEBHOOK_PUBLIC_KEY` on the project. Do not add `BLOB_READ_WRITE_TOKEN` to production or preview; the dashboard backup and restore routes use the Vercel runtime identity.

**2. Delete the existing Vercel project (if recreating)**

```bash
vercel project rm monitoring-dashboard --scope mentolabs
```

**3. Fill in credentials**

```bash
cp terraform/terraform.tfvars.example terraform/terraform.tfvars
# edit terraform/terraform.tfvars
```

**4. Init (+ one-time state migration if you have an existing local `terraform.tfstate`)**

```bash
pnpm infra:init
```

If a local `terraform/terraform.tfstate` was present from before the GCS backend was introduced, `terraform init` will detect it and prompt to migrate. Enter `yes` to copy it to GCS. This is a one-time step — afterwards GCS is authoritative and the local file can be deleted.

**5. Plan and review**

```bash
pnpm infra:plan
```

Read the complete plan and get explicit human approval before applying.

**6. Apply**

```bash
pnpm infra:apply -- -auto-approve
```

Terraform creates the Upstash Redis database, Vercel project,
Terraform-managed environment variables, and custom domain. It also writes the
gitignored `.vercel/project.json` link metadata to the operator checkout. If
that file is missing or stale, run `vercel link` and select the existing
`mentolabs/monitoring-dashboard` project.

**7. Trigger first deploy**

Push a dashboard-affecting commit, or run the guarded manual deploy wrapper:

```bash
pnpm deploy:dashboard
```

The wrapper anchors the deploy at the monorepo root, checks that the worktree
is clean, verifies Vercel authentication, and uses the locally linked
`.vercel/project.json`. Do not run a raw deploy from `ui-dashboard/`; its
package directory does not match the Git integration's repository-root upload
layout.

---

## Branch Strategy

```text
main
├── 🚀 auto-deploys to Vercel (when dashboard-affecting inputs change)
└── feature branches → PR → main

envio
├── 🚀 auto-deploys to Envio (multichain indexer, Celo + Monad + Polygon)
└── updated via: pnpm deploy:indexer
```

**Why a deploy branch?** Dashboard changes are frequent → auto-deploy on `main` push. Indexer changes are rare → manual push to the `envio` branch avoids unnecessary Envio redeployments.

---

## Troubleshooting

### Deploy cancelled with "Ignored Build Step"

The dashboard project intentionally skips builds when no dashboard-affecting
files changed. The skip script is `ui-dashboard/scripts/vercel-ignore-build.sh`;
it watches `ui-dashboard/`, `shared-config/`, workspace dependency metadata,
and `.lighthouserc.cjs` so Lighthouse-required PRs receive a preview.
The script uses local Git metadata when available, then falls back to GitHub's
API when Vercel has stripped `.git` from the uploaded source. It tries three
anchors in order:

1. **PR preview deployments** — Vercel provides `VERCEL_GIT_PULL_REQUEST_ID`.
   When the branch already has a previous deployment (`VERCEL_GIT_PREVIOUS_SHA`),
   the script diffs incrementally from that SHA — locally or via GitHub compare —
   so intermediate pushes that don't touch the dashboard skip instead of
   rebuilding the whole branch. On the first push (no previous deployment) it
   diffs from the merge base with `origin/main`, or, without local Git metadata,
   from GitHub's paginated PR file list.
2. **First-push branch fallback** — when Vercel ships neither
   `VERCEL_GIT_PULL_REQUEST_ID` nor `VERCEL_GIT_PREVIOUS_SHA` (which happens
   when `git push` outruns `gh pr create`), the script falls back to the merge
   base with `origin/main` when local Git exists. Without local Git, it uses the
   GitHub compare API only for single-commit branch pushes; multi-commit branch
   fallbacks build to avoid false skips.
3. **Subsequent branch / production deployments** — `VERCEL_GIT_PREVIOUS_SHA`
   is set, so the script diffs from that SHA locally or through GitHub compare
   to keep the resource-saving behavior.

If the script cannot prove a deployment is dashboard-clean, it builds. For
env-only changes that require a fresh production runtime, run the guarded
manual deploy wrapper from the monorepo root:

```bash
pnpm deploy:dashboard
```

The wrapper always deploys from the correct root and refuses a dirty worktree.

### Envio deployment fails

Check build logs in the Envio dashboard → Build Logs tab. Common issues:

- `pnpm install` fails → verify `pnpm-lock.yaml` is committed
- Config file not found → verify `config.multichain.mainnet.yaml` exists in `indexer-envio/`
- TypeScript errors → run `pnpm indexer:codegen` locally first; for reserve-yield changes run `pnpm --filter @mento-protocol/indexer-envio indexer:reserve-yield:test`

### Indexer not syncing

Check Envio dashboard → Metrics tab.

- Stuck at 0% → check RPC URL in config
- RPC rate-limited → contact Envio for HyperSync support
- Start block wrong → use a block at or before the first relevant event; the
  configured Celo default is `60664500`

### Force a fresh Envio sync

Do not delete the production indexer ad hoc. A fresh deploy SHA creates an
independent deployment from the configured start blocks; use the status and
verification commands above before promotion. If an incident requires an
uncached rebuild, use Envio's dashboard cache controls or coordinate with Envio
support so the current production deployment remains available until its
replacement is verified.

### Terraform state recovery

State is in GCS (`gs://mento-terraform-tfstate-6ed6/monitoring-monorepo/`) with object versioning. To recover a previous state version, download an older object version from the GCS bucket and run `terraform state push <file>`.

If state is unrecoverable, import existing resources back with `terraform import`. Key resource addresses:

```bash
terraform import vercel_project.dashboard <project-id>
terraform import upstash_redis_database.address_labels <database-id>
terraform import vercel_project_domain.monitoring monitoring.mento.org
```
