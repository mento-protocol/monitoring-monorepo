---
title: Critical-tier peg alerts post to #alerts-peg without paging
status: active
owner: eng
canonical: true
last_verified: 2026-12-16
scope: alerts
date: 2026-12
doc_type: adr
review_interval_days: 90
garden_lane: adrs-architecture
---

# ADR 0113 — Critical-tier peg alerts post to #alerts-peg without paging

## Status

Accepted (Dec 2026). Amends the delivery clauses of
[ADR 0045](0045-peg-paging-semantics.md). The measurand, thresholds,
blindness, corroboration, and rule set of ADR 0045 stay in force; only who is
notified changes.

## Context

ADR 0045 routed the critical tier (`Peg Deep-Venue Downside Critical` and
`Peg Blind While Stressed Critical`) to Splunk On-Call and to
`#alerts-critical` with an `@support-engineer` mention. In production, those
pages fired on market moves the on-call engineer cannot change. On
2026-12-16 a "Bitvavo sell price is 1549 bps below peg" EUROP alert paged.
The engineering lead decided these alerts should stop paging and post to a
dedicated channel, because they are not critical to on-call.

## Decision

- Critical-tier peg rules notify one Slack contact point,
  `Peg critical alerts (#alerts-peg)`, and nothing else. It has no Splunk
  On-Call integration and no `@support-engineer` mention. The Slack title shows
  a red status icon, not the page siren.
- `#alerts-peg` is a public channel owned by `alerts-delivery`
  (`alerts/infra/peg-alerts-channel.tf`), like `#alerts-bridges`. Grafana uses
  the channel name through `var.slack_channel_peg`.
- Warning-tier market signals stay in `#alerts-pools` and producer/source
  signals stay in `#alerts-infra`. The decision covered the paging alerts only,
  and the warning channels already carry those signals for other consumers.
- Rule names, the `severity = "critical"` label, and the `route = "page"` label
  stay unchanged. They are alert identity, and the dashboard's peg alert history
  validates them. Changing them would re-fire live alerts and break history
  parsing without changing who is notified.

## Consequences

- Nobody is woken up by a peg alert. A real de-peg is seen only by people who
  watch `#alerts-peg` or the Peg Monitoring dashboard. The breaker-decision
  runbook still applies when someone acts on one.
- `oncall_support_usergroup_id` is no longer read by any `alerts-rules`
  resource. Its CI secret wiring stays until a separate change retires it.
- The old `Peg pages (Splunk On-Call + #alerts-critical)` contact point and
  its VictorOps template stay, unrouted, for the apply that repoints the rules.
  Grafana rejects deleting a contact point that live rules reference, and a
  removed resource gives Terraform no ordering edge. A follow-up PR deletes
  both after that apply.
- Rollout order matters because one merge starts both stack workflows. Approve
  the `alerts-delivery` apply first and confirm `#alerts-peg` exists and the
  Grafana Alerts bot can post there. Only then approve `alerts-rules`;
  otherwise critical peg notifications fail with `channel_not_found`.
- A critical peg alert still firing when `alerts-rules` applies sends its
  recovery only to `#alerts-peg`, so its Splunk On-Call incident does not
  auto-resolve. Resolve any open Peg incident in Splunk by hand after the apply.
- To restore paging, re-add a contact point with a VictorOps integration under a
  new resource address and repoint `local.peg_notify_critical` to it.
