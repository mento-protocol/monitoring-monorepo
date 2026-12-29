#############################################
# QuickNode Webhook for Multisig Monitoring #
#############################################
# This module creates a QuickNode webhook that monitors Safe multisig events
# and sends them to the alert handler cloud function

# Delete old webhook before recreation: this module has no in-place update path
# 
# IMPORTANT: A remotely deleted webhook can make planning fail with 404. Stop
# before applying and use `(cd alerts/infra && ./scripts/fix-webhook-state.sh)`
# after explicit state-repair approval. Re-plan from the repository root with
# `pnpm alerts:infra:plan`; recreation belongs only to the protected main-branch
# workflow. Never use an ad hoc state removal followed by a local apply.
resource "null_resource" "pause_webhook_before_update" {
  # Include hash in a way that forces replacement
  # When hash changes, Terraform will replace this resource (destroy old, create new)
  triggers = {
    # Hash changes = resource replacement, not update
    webhook_data_hash = local.webhook_data_hash
    webhook_name      = var.webhook_name
    # Force replacement by including hash as a separate trigger
    replacement_trigger = local.webhook_data_hash
  }

  lifecycle {
    # Force replacement when triggers change (don't update in-place)
    create_before_destroy = false
  }

  # Run before Terraform tries to update the webhook
  # This deletes the old webhook and removes it from state, forcing recreation

  # Provisioner runs when resource is created/updated (when hash changes).
  # Explicit bash interpreter so the Bash-only constructs below (BASH_SOURCE,
  # `set -o pipefail`) work even when the parent shell is /bin/sh (e.g. dash).
  provisioner "local-exec" {
    interpreter = ["/bin/bash", "-c"]
    command     = <<-EOT
      set -euo pipefail

      # Scope state lookup strictly to THIS chain's module instance so
      # rehashing one chain's webhook can't yank a sibling chain's webhook
      # out of state (the original greedy `head -1` did exactly that).
      # The trailing `|| true` keeps the no-match case (grep returns 1) from
      # tripping pipefail on first-create runs — we explicitly handle the
      # empty STATE_PATH branch below.
      STATE_PATH=$(terraform state list | grep -F 'module.onchain_event_listeners["${var.chain_key}"].restapi_object.multisig_webhook' | head -1 || true)

      if [ -z "$STATE_PATH" ]; then
        echo "Webhook not found in state, skipping delete (first creation)"
        exit 0
      fi

      # Reuse the state parser used by the repair tool. Provider v3 renders
      # nested api_data/api_response IDs in addition to the resource-level ID.
      source "${path.module}/../scripts/common.sh"
      if ! WEBHOOK_ID=$(terraform_state_resource_id "$STATE_PATH"); then
        echo "Could not extract one resource-level webhook ID from state; refusing replacement" >&2
        exit 1
      fi

      if [ -n "$WEBHOOK_ID" ]; then
        echo "Pausing and deleting old webhook $WEBHOOK_ID to force recreation..."

        # Helper script lives in the module's sibling scripts/ dir. Resolve
        # via TF interpolation rather than $BASH_SOURCE since the heredoc is
        # passed as a -c string, where BASH_SOURCE[0] is empty.
        "${path.module}/../scripts/manage-quicknode-webhook.sh" pause-and-delete "$WEBHOOK_ID" "${var.quicknode_api_key}"

        # Remove from Terraform state so Terraform will create instead of
        # update. This provisioner runs inside the active Terraform apply, so
        # the nested state command must not try to reacquire the apply's lock.
        # `set -o pipefail` ensures failure is not masked by `head`.
        echo "Removing webhook from Terraform state..."
        terraform state rm -lock=false "$STATE_PATH" 2>&1 | head -5
        echo "Webhook removed from state - Terraform will create a new one"
      else
        echo "Webhook ID was empty; refusing replacement" >&2
        exit 1
      fi
    EOT
  }

}

# QuickNode webhook creation
# API Reference: https://www.quicknode.com/docs/webhooks/rest-api/webhooks/webhooks-rest-create-from-template
#
# Uses the `evmContractEvents` template (replaces the now-removed custom
# `filter_function` API). QuickNode filters logs by topic0 from the
# configured contracts, ABI-decodes, and delivers `{result: [...]}` in the
# shape the handler already expects.
resource "restapi_object" "multisig_webhook" {
  provider = restapi.quicknode
  path     = "/webhooks/rest/v1/webhooks/template/evmContractEvents"

  # Configure paths for reading and deleting webhooks
  # Note: any change recreates the webhook. QuickNode documents an update call
  # for template webhooks (PATCH), but this module does not use it yet.
  read_path    = "/webhooks/rest/v1/webhooks/{id}"
  destroy_path = "/webhooks/rest/v1/webhooks/{id}"

  # CRITICAL: Do NOT set update_path or update_method - this prevents update attempts entirely
  # Any configuration change will trigger replacement via replace_triggered_by lifecycle rule

  data = jsonencode({
    # Append hash to name to force replacement when config changes.
    # This ensures Terraform sees it as a different resource requiring recreation.
    name    = "${var.webhook_name}-${substr(local.webhook_data_hash, 0, 8)}"
    network = var.quicknode_network_name
    destination_attributes = {
      url            = var.webhook_endpoint_url
      security_token = var.quicknode_signing_secret
      compression    = var.compression
    }
    templateArgs = {
      contracts   = [for addr in var.multisig_addresses : lower(addr)]
      eventHashes = local.event_hashes
    }
  })

  id_attribute = "id"

  # Per-resource debug is route-gated: defaults to false to avoid leaking the
  # QuickNode API key + signing_secret in TF_LOG=DEBUG transcripts. Flip
  # var.debug_mode at the root only when actively debugging.
  debug = var.debug_mode

  lifecycle {
    # No in-place update path - force replacement for ANY change
    create_before_destroy = false # Delete old webhook before creating new one

    # Replace when configuration changes (via null_resource trigger)
    replace_triggered_by = [
      null_resource.pause_webhook_before_update
    ]

    # Prevent updates by ignoring server-managed fields that cause drift
    # QuickNode adds these fields in responses but we don't manage them
    ignore_changes = [
      # Ignore the entire data block to prevent drift detection from server-managed fields
      # Real config changes are detected via the hash in the webhook name
      data
    ]
  }

  # Ensure pause/delete happens before Terraform tries to update
  depends_on = [null_resource.pause_webhook_before_update]
}

# The former helper paused its live webhook whenever it was destroyed, also when
# only the QuickNode API key had changed. Drop it from state without a destroy.
# QuickNode documents no pause before a deletion, so nothing replaces it.
removed {
  from = null_resource.pause_webhook_on_destroy

  lifecycle {
    destroy = false
  }
}
