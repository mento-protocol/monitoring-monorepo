# A handler deployment must roll a revision in place. If the function or its
# public invoker bindings are replaced, or its URL becomes unknown at plan time,
# every QuickNode webhook is recreated and Safe events are lost meanwhile.
#
# How the assertions work: a replaced resource has an unknown id during the
# plan, and Terraform fails an assertion on an unknown value.

mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      email = "mock@example-project.iam.gserviceaccount.com"
    }
  }
}
mock_provider "archive" {}
mock_provider "random" {}

variables {
  project_id                    = "example-project"
  region                        = "europe-west1"
  project_service_account_email = "build@example-project.iam.gserviceaccount.com"
  cloudbuild_builder_dependency = "example"
  quicknode_signing_secret      = "example-signing-secret-of-32-chars-or-more"
  slack_bot_token               = "xoxb-example"
  pool_alert_channel_id         = "C00000POOLS"
  pool_polygon_rpc_url          = "https://polygon.example"
  pool_liquidity_watches        = []
  multisig_notifications = {
    first = {
      address           = "0x1111111111111111111111111111111111111111"
      name              = "First"
      chain             = "celo"
      alerts_channel_id = "C0000ALERTS"
      events_channel_id = "C0000EVENTS"
    }
  }
}

run "deployed" {
  module {
    source = "./onchain-event-handler"
  }

  # Leave out terraform_data.env_file: its provisioner would overwrite a
  # developer's local .env, also under mock providers.
  plan_options {
    target = [
      google_cloudfunctions2_function_iam_member.cloud_function_invoker,
      google_cloud_run_v2_service_iam_member.cloud_run_invoker,
    ]
  }
}

run "source_object_change_keeps_function_url" {
  command = plan

  module {
    source = "./onchain-event-handler"
  }

  override_data {
    target = data.archive_file.function_source
    values = {
      output_md5 = "changed-source"
    }
  }

  assert {
    condition     = output.function_url == run.deployed.function_url
    error_message = "A source change must keep the handler URL known and unchanged."
  }

  assert {
    condition     = google_cloudfunctions2_function.onchain_event_handler.build_config[0].source[0].storage_source[0].object == google_storage_bucket_object.function_source.name
    error_message = "The handler must build from the uploaded source object."
  }

  # New source reaches the function only because the object name changes with
  # the content of every deployed file. Tests cannot edit files, so compute the
  # expected name from the files on disk.
  assert {
    condition = google_storage_bucket_object.function_source.name == format("onchain-event-handler-%s.zip", md5(join("", [
      for f in sort(concat(
        ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"],
        [
          for f in fileset("onchain-event-handler", "src/**") : f
          if !endswith(f, ".test.ts") && !endswith(f, ".test.js") && !endswith(f, ".d.ts") && f != "src/fixtures-pool-liquidity-withdrawal.json"
        ],
      )) : filemd5("onchain-event-handler/${f}")
    ])))
    error_message = "The source object name must change with every deployed source file."
  }
}

run "setting_change_reaches_function_in_place" {
  command = plan

  module {
    source = "./onchain-event-handler"
  }

  variables {
    multisig_notifications = {
      first = {
        address           = "0x1111111111111111111111111111111111111111"
        name              = "First"
        chain             = "celo"
        alerts_channel_id = "C000CHANGED"
        events_channel_id = "C0000EVENTS"
      }
      second = {
        address           = "0x2222222222222222222222222222222222222222"
        name              = "Second"
        chain             = "ethereum"
        alerts_channel_id = "C000CHANGED"
        events_channel_id = "C0000EVENTS"
      }
    }
  }

  assert {
    condition     = google_cloudfunctions2_function.onchain_event_handler.service_config[0].environment_variables["SLACK_CHANNEL_ALERTS"] == "C000CHANGED"
    error_message = "A changed Slack channel must reach the handler."
  }

  assert {
    condition     = jsondecode(google_cloudfunctions2_function.onchain_event_handler.service_config[0].environment_variables["MULTISIG_CONFIG"])["second"].address == "0x2222222222222222222222222222222222222222"
    error_message = "A new Safe must reach the handler."
  }

  assert {
    condition     = output.function_url == run.deployed.function_url
    error_message = "A setting change must keep the handler URL known and unchanged."
  }

  assert {
    condition = (
      google_cloudfunctions2_function_iam_member.cloud_function_invoker.id != ""
      && google_cloud_run_v2_service_iam_member.cloud_run_invoker.id != ""
    )
    error_message = "A setting change must not replace the public invoker bindings."
  }
}

run "secrets_use_numeric_versions" {
  command = plan

  module {
    source = "./onchain-event-handler"
  }

  assert {
    condition = alltrue([
      for secret in google_cloudfunctions2_function.onchain_event_handler.service_config[0].secret_environment_variables :
      secret.version != "latest"
    ])
    error_message = "A rotated secret must roll a revision, so the handler must not use version \"latest\"."
  }
}
