resource "grafana_contact_point" "peg_market_warning" {
  for_each = local.peg_alert_instances

  name = local.peg_contact_point_names.market_warning

  slack {
    token     = var.slack_bot_token
    recipient = var.slack_channel_pools
    title     = local.peg_slack_title
    text      = local.peg_slack_message
  }

  depends_on = [
    grafana_message_template.peg_slack_message["peg-monitoring"],
  ]
}

resource "grafana_contact_point" "peg_ops_warning" {
  for_each = local.peg_alert_instances

  name = local.peg_contact_point_names.ops_warning

  slack {
    token     = var.slack_bot_token
    recipient = var.slack_channel_infra
    title     = local.peg_slack_title
    text      = local.peg_slack_message
  }

  depends_on = [
    grafana_message_template.peg_slack_message["peg-monitoring"],
  ]
}

# Critical-tier peg alerts are informational: Mento cannot act on an
# exchange's order book, so they post to #alerts-peg and never page Splunk
# On-Call or mention @support-engineer.
resource "grafana_contact_point" "peg_critical" {
  for_each = local.peg_alert_instances

  name = local.peg_contact_point_names.critical

  slack {
    token     = var.slack_bot_token
    recipient = var.slack_channel_peg
    title     = local.peg_slack_title
    text      = local.peg_slack_message
  }

  depends_on = [
    grafana_message_template.peg_slack_message["peg-monitoring"],
  ]
}

# Retired by ADR 0113: no rule routes here any more. It stays for the apply
# that repoints the rule group, because Grafana rejects deleting a contact
# point that live rules still reference and a removed resource gives Terraform
# no ordering edge. Delete it, its name local and the Peg VictorOps message
# template in a follow-up PR once that apply has landed.
resource "grafana_contact_point" "peg_page" {
  for_each = local.peg_alert_instances

  name = local.peg_retired_page_contact_point_name

  slack {
    token     = var.slack_bot_token
    recipient = var.slack_channel_critical
    title     = local.peg_slack_title
    text      = local.peg_slack_message
  }

  victorops {
    url         = var.splunk_on_call_alerts_webhook_url
    title       = local.peg_victorops_title
    description = local.peg_victorops_message
  }

  depends_on = [
    grafana_message_template.peg_slack_message["peg-monitoring"],
    grafana_message_template.peg_victorops_message["peg-monitoring"],
  ]
}

locals {
  peg_contact_point_names = {
    market_warning = "Peg market warnings (#alerts-pools)"
    ops_warning    = "Peg producer warnings (#alerts-infra)"
    # Grafana uses the contact-point name as identity, and renaming one in
    # place forces a delete while alert rules still refer to the old name.
    # The former paging point was retired by adding this one under a new
    # resource address; see the retired peg_page resource above.
    critical = "Peg critical alerts (#alerts-peg)"
  }

  peg_retired_page_contact_point_name = "Peg pages (Splunk On-Call + #alerts-critical)"

  peg_notify_market_warning = {
    contact_point   = local.peg_contact_point_names.market_warning
    group_by        = ["alertname", "grafana_folder", "asset", "source", "policy_version"]
    group_wait      = "1m"
    group_interval  = "10m"
    repeat_interval = "4h"
  }

  peg_notify_ops_warning = {
    contact_point   = local.peg_contact_point_names.ops_warning
    group_by        = ["alertname", "grafana_folder", "asset", "source", "policy_version"]
    group_wait      = "1m"
    group_interval  = "10m"
    repeat_interval = "4h"
  }

  peg_notify_critical = {
    contact_point   = local.peg_contact_point_names.critical
    group_by        = ["alertname", "grafana_folder", "asset", "source", "policy_version"]
    group_wait      = "30s"
    group_interval  = "5m"
    repeat_interval = "1h"
  }
}
