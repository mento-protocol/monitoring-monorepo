locals {
  name          = "envio-indexer"
  registry_host = "${var.region}-docker.pkg.dev"
  indexer_image = "${local.registry_host}/${var.project_id}/${google_artifact_registry_repository.indexer.repository_id}/indexer-envio:${var.indexer_image_tag}"
  # Google's documented source range for IAP TCP forwarding.
  iap_source_range = "35.235.240.0/20"
}

resource "google_project_service" "apis" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "compute.googleapis.com",
    "iap.googleapis.com",
    "monitoring.googleapis.com",
    "secretmanager.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ── Image registry and build identity ────────────────────────────────────────

# trunk-ignore(checkov/CKV_GCP_84): Images hold only public source and dependencies; Google-managed encryption is enough, and a KMS key would add custody and cost.
resource "google_artifact_registry_repository" "indexer" {
  location      = var.region
  repository_id = "indexer"
  format        = "DOCKER"
  description   = "Self-hosted Envio indexer images."

  depends_on = [google_project_service.apis]
}

resource "google_service_account" "builder" {
  account_id   = "indexer-builder"
  display_name = "Indexer image builder"
  description  = "Cloud Build executor for indexer-envio images. Writes only to the indexer repository."
}

resource "google_artifact_registry_repository_iam_member" "builder_writer" {
  location   = google_artifact_registry_repository.indexer.location
  repository = google_artifact_registry_repository.indexer.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.builder.email}"
}

resource "google_project_iam_member" "builder_logs" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.builder.email}"
}

# ── Runtime identity and secrets ─────────────────────────────────────────────

resource "google_service_account" "vm" {
  account_id   = "indexer-vm"
  display_name = "Indexer VM runtime"
  description  = "Runs the self-hosted indexer. Reads its one runtime secret and pulls its image."
}

resource "google_secret_manager_secret" "runtime_env" {
  secret_id = "indexer-runtime-env"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The payload enters through an ephemeral variable and ends at this
# write-only argument, so it never appears in plan or state.
resource "google_secret_manager_secret_version" "runtime_env" {
  secret                 = google_secret_manager_secret.runtime_env.id
  secret_data_wo         = var.runtime_env
  secret_data_wo_version = var.runtime_env_version
  deletion_policy        = "DISABLE"

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "vm_reads_runtime_env" {
  secret_id = google_secret_manager_secret.runtime_env.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.vm.email}"
}

resource "google_artifact_registry_repository_iam_member" "vm_pulls_images" {
  location   = google_artifact_registry_repository.indexer.location
  repository = google_artifact_registry_repository.indexer.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.vm.email}"
}

resource "google_project_iam_member" "vm_logs" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.vm.email}"
}

resource "google_project_iam_member" "vm_metrics" {
  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.vm.email}"
}

# ── Network ──────────────────────────────────────────────────────────────────

resource "google_compute_address" "indexer" {
  name         = local.name
  region       = var.region
  address_type = "EXTERNAL"
  description  = "Static IP for ${var.indexer_domain}. The GoDaddy A record points here."

  depends_on = [google_project_service.apis]
}

# trunk-ignore(checkov/CKV_GCP_106): Caddy uses port 80 only for ACME HTTP-01 certificate issuance and the HTTP-to-HTTPS redirect.
resource "google_compute_firewall" "https" {
  name          = "${local.name}-https"
  network       = var.network
  direction     = "INGRESS"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.name]

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
}

resource "google_compute_firewall" "iap_ssh" {
  name          = "${local.name}-iap-ssh"
  network       = var.network
  direction     = "INGRESS"
  source_ranges = [local.iap_source_range]
  target_tags   = [local.name]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# ── Data disk and snapshots ──────────────────────────────────────────────────

# trunk-ignore(checkov/CKV_GCP_37): The disk holds an index rebuilt from public chain data; Google-managed encryption is enough, and CSEK needs the raw key at every attach.
resource "google_compute_disk" "data" {
  name = "${local.name}-data"
  type = "pd-balanced"
  zone = var.zone
  size = var.data_disk_size_gb

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

resource "google_compute_resource_policy" "hourly_snapshots" {
  name   = "${local.name}-hourly"
  region = var.region

  snapshot_schedule_policy {
    schedule {
      hourly_schedule {
        hours_in_cycle = 1
        start_time     = "00:00"
      }
    }

    retention_policy {
      max_retention_days    = 3
      on_source_disk_delete = "KEEP_AUTO_SNAPSHOTS"
    }

    snapshot_properties {
      storage_locations = [var.region]
      labels            = { app = local.name }
    }
  }
}

resource "google_compute_disk_resource_policy_attachment" "data_snapshots" {
  name = google_compute_resource_policy.hourly_snapshots.name
  disk = google_compute_disk.data.name
  zone = var.zone
}

# ── VM ───────────────────────────────────────────────────────────────────────

# trunk-ignore(checkov/CKV_GCP_38,checkov/CKV_GCP_40): The VM serves the public HTTPS endpoint from its static IP with no load balancer (ADR 0114); its boot disk holds only the OS and pulled images.
resource "google_compute_instance" "indexer" {
  name         = local.name
  machine_type = var.machine_type
  zone         = var.zone
  tags         = [local.name]

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 20
      type  = "pd-balanced"
    }
  }

  attached_disk {
    source      = google_compute_disk.data.id
    device_name = "indexer-data"
  }

  network_interface {
    network = var.network
    access_config {
      nat_ip = google_compute_address.indexer.address
    }
  }

  service_account {
    email  = google_service_account.vm.email
    scopes = ["cloud-platform"]
  }

  shielded_instance_config {
    enable_secure_boot = true
  }

  metadata = {
    enable-oslogin           = "TRUE"
    block-project-ssh-keys   = "TRUE"
    indexer-compose          = file("${path.module}/../compose.yaml")
    indexer-caddyfile        = file("${path.module}/../Caddyfile")
    indexer-image            = local.indexer_image
    indexer-domain           = var.indexer_domain
    indexer-secret           = google_secret_manager_secret.runtime_env.secret_id
    indexer-registry         = local.registry_host
    indexer-format-data-disk = tostring(var.format_data_disk)
    # The startup-script key updates in place. The metadata_startup_script
    # argument would force a VM replacement on every script change.
    startup-script = file("${path.module}/startup.sh")
  }

  # Image and compose changes apply on the next boot or a manual redeploy
  # (runbook). They must not force a VM replacement.
  allow_stopping_for_update = true

  depends_on = [
    google_secret_manager_secret_iam_member.vm_reads_runtime_env,
    google_artifact_registry_repository_iam_member.vm_pulls_images,
  ]
}

# ── Uptime check (stopgap until the January alerts) ──────────────────────────

resource "google_monitoring_notification_channel" "email" {
  for_each     = toset(var.alert_emails)
  display_name = "Indexer uptime: ${each.value}"
  type         = "email"
  labels       = { email_address = each.value }
}

resource "google_monitoring_uptime_check_config" "graphql" {
  display_name = "${var.indexer_domain} GraphQL"
  timeout      = "10s"
  period       = "60s"

  http_check {
    path                = "/v1/graphql"
    port                = 443
    use_ssl             = true
    validate_ssl        = true
    request_method      = "POST"
    content_type        = "USER_PROVIDED"
    custom_content_type = "application/json"
    body                = base64encode(jsonencode({ query = "{ _meta { chainId } }" }))
  }

  content_matchers {
    content = "\"chainId\""
    matcher = "CONTAINS_STRING"
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = var.indexer_domain
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_monitoring_alert_policy" "uptime" {
  display_name = "${var.indexer_domain} is down"
  combiner     = "OR"

  conditions {
    display_name = "Uptime check failing"
    condition_threshold {
      filter          = "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND resource.type=\"uptime_url\" AND metric.label.check_id=\"${google_monitoring_uptime_check_config.graphql.uptime_check_id}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 1
      duration        = "300s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_NEXT_OLDER"
        cross_series_reducer = "REDUCE_COUNT_FALSE"
        group_by_fields      = ["resource.label.*"]
      }
    }
  }

  notification_channels = [for c in google_monitoring_notification_channel.email : c.id]

  documentation {
    content   = "Public GraphQL on ${var.indexer_domain} failed uptime checks from more than one region for 5 minutes. Runbook: indexer-selfhost/RUNBOOK.md. Rollback: set hasura_url back to the hosted endpoint."
    mime_type = "text/markdown"
  }
}
