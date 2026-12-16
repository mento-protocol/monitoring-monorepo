# Peg alerts carry a bounded decision package in annotations. Dedicated named
# templates keep peg-only fields out of the protocol-wide dispatchers. Template
# names are globally unique inside Grafana; contact points depend on these
# resources explicitly because their template calls are plain strings. Grafana
# hardcodes the Slack attachment title_link to its alert detail page. Keep that
# title to one status icon. Render the linked human title in the message body.
#
# Each peg message template holds two defines: the channel's title and its
# message. Keep them in one resource; a separate title template takes a slot
# under the Grafana Cloud template cap. See "Message template cap" in
# README.md before editing.

resource "grafana_message_template" "peg_slack_message" {
  for_each = local.peg_alert_instances

  name     = "Peg - Slack Message"
  template = <<-EOT
{{ define "peg.slack.title" -}}
{{ $stopped := false }}{{ range .Alerts.Resolved }}{{ if ne (index .Annotations "grafana_state_reason") "" }}{{ $stopped = true }}{{ end }}{{ end }}{{ if (len .Alerts.Firing) }}{{ if eq .CommonLabels.severity "critical" }}🔴{{ else }}🟡{{ end }}{{ else if $stopped }}⚪{{ else }}✅{{ end }}
{{- end }}

{{ define "peg.slack.message" }}
{{ range .Alerts.Firing -}}
{{ with .Annotations.summary }}*<https://monitoring.mento.org/peg-monitoring|{{ . }}>*{{ else }}*<https://monitoring.mento.org/peg-monitoring|Peg monitoring needs attention>*{{ end }}
{{ with .Annotations.asset_name }}*Asset:* {{ . }}{{ end }}
{{ with .Annotations.source_name }}*Source:* {{ . }}{{ end }}
{{ with .Annotations.executable_price }}*Executable price:* {{ . }}{{ end }}
{{ with .Annotations.deviation_bps }}*Downside deviation:* {{ . }} bps{{ end }}
{{ with .Annotations.premium_bps }}*Premium:* {{ . }} bps{{ end }}
{{ with .Annotations.spread_bps }}*Spread:* {{ . }} bps{{ end }}
{{ with .Annotations.fill }}*Executable fill:* {{ . }}{{ end }}
{{ with .Annotations.listing_state }}*Listing state:* {{ . }}{{ end }}
{{ with .Annotations.listing_check_age }}*Listing checked:* {{ . }}{{ end }}
{{ with .Annotations.structural_saturation }}*Structural saturation:* {{ . }}{{ end }}
{{ with .Annotations.corroboration }}*Corroboration:* {{ . }}{{ end }}
{{ with .Annotations.action }}*Action:* {{ . }}{{ end }}
*Started:* {{ .StartsAt.Format "Mon Jan 02 15:04 UTC" }}
*Alert ID:* `{{ .Fingerprint }}`
{{ end -}}
{{ range .Alerts.Resolved -}}
{{ if ne (index .Annotations "grafana_state_reason") "" }}*<https://monitoring.mento.org/peg-monitoring|Peg alert stopped without recovery confirmation>*
- Grafana stopped the alert for a non-threshold state transition. This does not confirm recovery.
{{ else }}{{ with .Annotations.resolved_summary }}*<https://monitoring.mento.org/peg-monitoring|{{ . }}>*{{ else }}*<https://monitoring.mento.org/peg-monitoring|Peg monitoring recovered>*{{ end }}{{ end }}
{{ with .Annotations.asset_name }}*Asset:* {{ . }}{{ end }}
{{ with .Annotations.source_name }}*Source:* {{ . }}{{ end }}
*Ended:* {{ .EndsAt.Format "Mon Jan 02 15:04 UTC" }}
*Alert ID:* `{{ .Fingerprint }}`
{{ end -}}
{{ if and (eq (len .Alerts.Firing) 0) (eq (len .Alerts.Resolved) 0) }}No peg alerts are present in this notification.{{ end }}
{{ end }}
EOT
}

locals {
  peg_slack_title   = "{{ template \"peg.slack.title\" . }}"
  peg_slack_message = "{{ template \"peg.slack.message\" . }}"
}
