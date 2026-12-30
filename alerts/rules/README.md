<!-- agent-context: title="Grafana Alert Rules" status=active owner=eng canonical=true last_verified=2026-08-21 doc_type=runbook scope=alerts/rules review_interval_days=90 garden_lane=operator-runbooks -->

# alerts/rules

Grafana Cloud protocol alert rules, global routing, contact points, and message
templates for Mento monitoring.

## Scope

- **In this module:** protocol `grafana_rule_group` resources for FPMM pool health, VirtualPool oracle freshness, oracle report quality, oracle relayers, reserve balances, trading modes, trading limits, indexer health, CDP (Liquity v2) markets, metrics-bridge liveness, and policy-versioned peg monitoring, plus Aegis service-health and Aegis testnet-health rule groups. This stack also owns the singleton `grafana_notification_policy`, protocol/Aegis/peg contact points, message templates, mute timings, and protocol folders.
- **Also in this module:** record-only Grafana Synthetic Monitoring HTTP checks for the production web apps and the analytics API ([`synthetic-monitoring.tf`](synthetic-monitoring.tf)). See [Synthetic checks](#synthetic-checks).
- **Not in this module:** the Aegis dashboard and the Aegis Grafana folder. Those stay in [`aegis/terraform`](../../aegis/terraform); the relocated rule group references the externally owned Aegis folder UID from `main.tf`.
- **Folder convention:** one folder per `service` label (`FPMMs`, `Oracles`, `Indexer`, `Metrics Bridge`, `Peg Monitoring`, `Oracle Relayers`, `Reserve`, `Trading Modes`, `Trading Limits`, `CDPs`).

The CDP folder includes the `CDP System Parameters Not Loaded` warning. It
fires when a joined CDP market row reports an incomplete SystemParams snapshot
for 10 minutes. A sample counts only while the unlabeled
`mento_cdp_last_successful_poll` marker, which proves a successful CDP query and
full publication, is younger than 90 seconds. The rule carries the last such
sample for at most 6 minutes, so a short data gap neither closes nor restarts
the alert, and the alert can rest on a poll about 7.5 minutes old.
`liquity.systemParams.deadContract` is one
possible exact diagnostic cause; inspect the indexer logs for the cause. Query
and update failures keep the prior CDP bundle while the marker ages. Metrics
Bridge Poll Errors owns `cdp_query` and `cdp_update` failures, the CDP marker
owns CDP freshness, and the bridge liveness rule owns a full bridge outage.

The other three CDP state rules (`CDP System Shutdown`, `CDP Stability Pool
Below Floor` and `CDP Stability Pool Thin`) use `KeepLast`: they hold their state
while the query returns nothing, without a time limit.

## State

Separate from `terraform/` (platform) and `aegis/terraform`: `gs://mento-terraform-tfstate-6ed6/alerts-rules`. See [`docs/terraform.md`](../../docs/terraform.md) for the stack registry and completed Aegis-to-alerts state migration record.

## Prerequisites

1. **Slack app with bot token.** The "Grafana Alerts" app needs `chat:write` + `chat:write.public` scopes and must be invited (`/invite @Grafana Alerts`) to every channel it posts to. Current set: `#alerts-bridges`, `#alerts-critical`, `#alerts-oracles`, `#alerts-peg`, `#alerts-pools`, `#alerts-cdps`, `#alerts-reserve`, `#alerts-infra`, `#alerts-testnet`, and the deprecated compatibility channel `#alerts-warning`. CDP warnings route to `#alerts-cdps`; CDP criticals route to `#alerts-critical`.
2. **Grafana Cloud service account token** with `Admin` role in the `clabsmento` stack (Grafana Cloud → Administration → Service accounts).
3. **Splunk On-Call webhook URL** for page-severity protocol/Aegis routes.

## Running

From the repository root:

```bash
cp alerts/rules/terraform.tfvars.example alerts/rules/terraform.tfvars
# Paste the Slack bot token, @support-engineer usergroup ID, Grafana SA token,
# and Splunk webhook into terraform.tfvars.

pnpm alerts:rules:init
pnpm alerts:rules:plan
# Apply happens via CI on merge to main (.github/workflows/alerts-rules.yml).
# The `production-infra` GitHub Environment enforces required-reviewer approval before
# the apply job runs. Do not run `terraform -chdir=alerts/rules apply` locally
# from a feature branch — it will fight CI on the next merge.
# An approved local break-glass apply must pass `-parallelism=1`: Grafana
# returns 409 on concurrent message-template writes.
```

All rule/routing inputs that lack safe defaults live in
`alerts/rules/terraform.tfvars` (gitignored). This matches the pattern of
`terraform/terraform.tfvars`: one file, one place per stack.

### Static checks

Run `pnpm alerts:rules:lint` after changing alert rules or metrics-bridge gauge
names. The check parses extracted PromQL expressions from `alerts/rules/*.tf`
and cross-checks every referenced `mento_pool_*` / `mento_cdp_*` metric against
the gauges registered in `metrics-bridge/src/metrics.ts` and
`metrics-bridge/src/cdp-metrics.ts`, and every referenced `mento_peg_*` metric
against `metrics-bridge/src/peg/metrics.ts`.

CI runs this in the `CI / Lint + test root scripts` job, along with
`pnpm alerts:rules:lint:test` for extractor and failure-case coverage.

## Synthetic checks

[`synthetic-monitoring.tf`](synthetic-monitoring.tf) runs a Grafana Synthetic
Monitoring HTTP check every 5 minutes from Frankfurt and NorthVirginia against
`app.mento.org`, `reserve.mento.org`, `governance.mento.org`,
`monitoring.mento.org` and the analytics API health endpoint. Each passes on
HTTP 200 over TLS within 10 s. Results land in `grafanacloud-prom` as
`probe_success{job, instance, probe}` and `sm_check_info`; the
`dashboard-availability` SLO in [`alerts/slo/slos.yaml`](../slo/slos.yaml)
reads the `ui-dashboard` job. The checks page nobody: no rule in this stack
reads them and Synthetic Monitoring alerting stays off.

The analytics API check tests liveness only. `/api/v1/health` answers 200 with
`"status":"error"` whenever one dependency check fails, and one always fails
while `SENTRY_DSN` is unset in production.

The provider needs a Synthetic Monitoring access token, separate from the
service account token. Generate it in Grafana Cloud → Testing & synthetics →
Synthetics → Config → Access tokens, set it as
`grafana_synthetic_monitoring_access_token` in the platform stack's gitignored
`terraform/terraform.tfvars`, and run the human-approved platform plan/apply.
The platform stack mirrors it into the
`TF_VAR_SYNTHETIC_MONITORING_ACCESS_TOKEN` Actions secret that
`alerts-rules.yml` and `terraform-drift.yml` read; then dispatch the
alerts-rules apply from `main`. While the secret is missing the variable is
empty and the file manages nothing. So emptying or deleting the secret makes
the next alerts-rules apply destroy all five checks: rotate by replacing the
tfvar value in place, never by clearing it first.
5 checks × 2 locations × 12 runs an hour is about 86,400 executions a month;
check the Grafana Cloud plan before adding targets, locations or frequency.

## Peg alert ladder

The source-generated peg ladder reads `peg-thresholds.json` once and generates
exact-version active and retained-previous rule sets. A reviewed source change
sets the singleton `local.peg_alerts_enabled` switch to the literal `true`,
which creates its folder, templates, contact points, and rule group. Market
warnings route to `#alerts-pools`, producer and source warnings route to
`#alerts-infra`, and critical-tier rules post to `#alerts-peg` only. No Peg
rule pages Splunk On-Call or mentions `@support-engineer`
([ADR 0113](../../docs/adr/0113-peg-critical-tier-posts-without-paging.md)).
The `#alerts-peg` channel belongs to `alerts-delivery`; apply and verify it
before the `alerts-rules` apply that repoints the critical tier. Peg
rules use direct rule-level contact points and never inherit the FX-weekend
mute. Blind rules compare the producer's exact consecutive deep-poll count with
policy; they do not infer 30-second poll history from Grafana's 60-second
evaluation clock.

The Peg activation apply is complete and its rules are live in Grafana
([#1680](https://github.com/mento-protocol/monitoring-monorepo/pull/1680),
[#1685](https://github.com/mento-protocol/monitoring-monorepo/pull/1685)).
Later rule changes take the ordinary trusted-main plan and human-approved
apply; `peg-thresholds.json` rollovers go through the protected publication
and generation-pin sequence in
[`docs/deployment.md`](../../docs/deployment.md). Follow
[`docs/notes/peg-monitoring.md`](../../docs/notes/peg-monitoring.md) for the
dependency boundary, exact source checks, and rollback order.

Registry-rot rules cover every non-deep policy source, including display-only
sources. Critical-path-unreachable rules cover only the policy-designated deep
source. Both read the producer's current `absent` state and bounded consecutive
absence gauge, then require a fresh authoritative listing timestamp. They do
not infer checks from Grafana scrapes or gate on book health. Indexed-pool-
unreachable rules separately cover ADR-0043 structural reachability while the
exact-version asset poll remains fresh; the heartbeat rule remains the total
loop-outage detector.

All three rule classes use `for = "0s"`, `no_data_state = "OK"`, and the
warning-only `#alerts-infra` contact point. Missing or stale listing evidence
is unknown rather than delisting, and none of these rules pages. The
[onboarding and re-census runbook](../../docs/notes/peg-monitoring-onboarding.md)
owns source onboarding, exact-pair re-census, and cleanup. Its
[critical alert response](../../docs/notes/peg-monitoring-onboarding.md#5-respond-to-a-critical-peg-alert)
owns the human handoff from triage through Safe execution and recovery
verification.

## Producer-first rollout and rollback

For any new rule with `no_data_state = "Alerting"`, confirm its production
metric series exists before approving the `alerts-rules` apply. A merge can
start the producer deployment and the protected Terraform workflow in
parallel; keep the `production-infra` approval pending until the producer is
deployed and the exact rule query returns the expected series. Scheduled mute
timings, including the FX-weekend mute, are not deployment silences. Peg rules
never use that mute and require a complete active decision-history window
before their protected apply can be approved.

Reverse the dependency for rollback. First merge a reviewed source change that
sets `local.peg_alerts_enabled` to `false`, then obtain the human-approved
`alerts-rules` apply and confirm the Peg consumers are absent. Only then
withdraw a producer metric or roll back its service/indexer. This order also
applies to warning rules with `no_data_state = "OK"` so stale rule definitions
do not conceal an incomplete rollback.
The Polygon-specific producer checks and ordered steps are in
[`docs/notes/polygon-monitoring.md`](../../docs/notes/polygon-monitoring.md).

## Smoke test

Before applying Aegis testnet-health rules, confirm Aegis has recently emitted
successful `view_call_query_duration_count` samples for `celoSepolia` and
`monadTestnet`. Each no-successful-poll query falls back to zero while the last
global `lastUpdatedAt` heartbeat is less than 12 minutes old. This window keeps
the chain result through the global page's five-minute stale threshold,
five-minute hold, firing evaluation, and one full evaluation interval. A
range maximum preserves the last nonzero heartbeat when a restarted Aegis
instance first exposes the gauge as zero. A missing chain can alert while other
Aegis calls still report data. After the handoff window, a complete data outage
produces no per-chain result and stays owned by the production
`Aegis does not report new data` page.

After the gated apply, verify rule evaluation in Grafana and delivery to the
expected Slack channel. A synthetic threshold test changes production alerting:
obtain explicit approval and use a reviewed temporary PR plus a reviewed revert,
each applied through the `production-infra` gate. Never run a local apply for
the test. For deviation state transitions, the bridge emits a short-lived
transition marker and the transition contact points intentionally do not send a
second resolve message.

## Service label routing

FPMM pool/deviation-transition, oracle, CDP, indexer, metrics-bridge, peg, and
Aegis testnet-health rule groups use rule-level `notification_settings`.
Relayer, reserve, trading-mode, trading-limit, and Aegis service-health rules
use the global notification policy and route by `service`, `severity`, `chain`,
and `rateFeed` labels. Aegis testnet-health rules route to `#alerts-testnet` via
`service=aegis-testnet` and do not depend on a testnet metrics bridge or hosted
testnet pool indexer.

Each trading-limit rule also carries a `pool_url` annotation,
`https://monitoring.mento.org/limit/{{ $labels.limitIdValue }}`. The dashboard
route trades that bytes32 limit id for the wrapping VirtualPool and opens its
Limits tab; a limit no VirtualPool indexes gets a short explanation rather than
a 404. The Slack and VictorOps trading-limit templates print the link only
when the annotation is present.

## Message template cap

Grafana Cloud stops accepting new notification templates once 30 exist.
Creation then fails at apply time with an empty HTTP 429, while updates to
existing templates keep working, so it reads like rate limiting but never
clears. `pnpm alerts:rules:lint` counts the `grafana_message_template`
resources in this stack and fails above a budget of 25, which keeps five slots
below the cap. The limit then shows up on the PR rather than as a half-applied
production change. The stack holds 15 templates. A template can hold
several `define` blocks, so new definitions can ride on a related existing
template (the refiller alert's Splunk title and message live in the signer
low-balance template) instead of taking a slot of their own.

Move a `define` to another template in two applies. Grafana parses every
template into one set and accepts a repeated define name, but either copy may
be used, so a duplicate is harmless only while both copies are identical.
Grafana asks for unique names, so keep a duplicate only for the length of a
move. A missing name fails every
notification that calls it. Terraform does not order an update against the
deletion of an unrelated resource. The first apply adds the define to the
receiving template, and only a later apply deletes the old template.

The alert-type and peg titles took that path. Each `*_alert_message` template
in `message-templates-slack.tf` and `message-templates-victorops.tf`, and each
peg message template in `peg-message-templates.tf`, holds its title define next
to its message define. The separate title templates are gone, which freed 15
slots. Put a new alert type's title in its message template, not in a template
of its own.

## Relayer wallet balances

Both rules live in `rules-oracle-relayers.tf` and take their numbers from the
`relayer_burn` map in `relayer-balance-locals.tf`, in days of runway rather than
flat token amounts. The burn figures mirror the `DAILY_COST` table in the
oracle-relayer refill script; update both together.

| Rule                                      | Fires when                                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Low <token> Balance [<chain>]`           | A relayer signer holds less than ~5 days of its relay burn. One rule per chain, plus one per `signer_classes` entry for feeds that burn at a different pace (two-aggregator Celo feeds, Celo gas feeds, hourly Monad stablecoin feeds). |
| `Low Refiller Balance [<chain>]`          | Early warning, yellow, repeats once a day: the refiller wallet (`owner="RelayerRefiller"`) holds less than 14 days of the chain's relay burn. Top up this week. Testnets use a floor of one full round of top-ups instead.              |
| `Refiller Cannot Cover Refills [<chain>]` | Urgent, red, prod only, repeats every 4h: the wallet is below the largest plausible single run of top-ups (1,500 CELO, 2,000 POL, 700 MON), so the next refill may fail. Top up now.                                                    |

The daily `refill-relayers-<chain>` cloud function tops a signer up once it
drops below 7 days, paying from the refiller wallet. So the refiller alerts are
the early warning (fund the wallet; it says nothing about the signers' own balances), and a signer
alert means the automation is not keeping up: check the function's
`Refill failed` log lines (`labels.rateFeed="refill-relayers"`) and the
refiller balance. Both route to `#alerts-oracles` (prod) or `#alerts-testnet`
at warning/info severity and never page.

Both refiller levels come from one rule block and share their templates; the
`urgency` label, present only on the urgent rule, picks the wording and the
title colour. The Slack side bar follows the same level: `slack_alerts_oracles`
and `slack_alerts_testnet` (`protocol-contact-points.tf`) render it yellow for
the early warning and Grafana's own default red/green everywhere else,
including the urgent level (`oracle_relayer_slack_color` in
`relayer-balance-locals.tf`). Two things are easy to break here. The
early-warning rule's label set is its identity in Grafana, so adding a label
to it resolves and re-fires whatever is firing at deploy time. And the
provider tracks rule UIDs by position in the group, so new rules are appended,
never interleaved. `relayer-balance-alerts.tftest.hcl` pins both.

**Rollout order.** These rules alert on missing data, so a new owner (a new
signer, or the refiller on a new chain) must be published by Aegis before the
rule that selects it is applied. Merge deploys Aegis on its own; approve this
stack's `production-infra` apply only after that deploy has succeeded and the
series is visible in Grafana. Approving early raises NoData alerts until Aegis
catches up.

## Bridge transfers

The [bridge alert runbook](../../docs/notes/bridge-transfer-alerting.md) owns
thresholds, freshness, routing, apply order and recovery limits. Warnings use
`#alerts-bridges`; pages bundle Splunk On-Call with `#alerts-critical`; observation
failures use `#alerts-infra`. The channel belongs to `alerts-delivery`. Apply and
verify that channel before enabling these rules.
