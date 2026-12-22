variable "project_id" {
  description = "GCP project that hosts the indexer."
  type        = string
  default     = "mento-monitoring"
}

variable "region" {
  description = "Region for the VM, disk, snapshots, static IP and image registry."
  type        = string
  default     = "europe-west1"
}

variable "zone" {
  description = "Zone for the VM and its data disk."
  type        = string
  default     = "europe-west1-b"
}

variable "network" {
  description = "VPC network for the VM."
  type        = string
  default     = "default"
}

variable "machine_type" {
  description = "Indexer VM shape. ADR records why one e2-standard-2."
  type        = string
  default     = "e2-standard-2"
}

variable "data_disk_size_gb" {
  description = "Persistent data disk for Postgres, the Envio effect cache and Caddy's certificates."
  type        = number
  default     = 50
}

variable "indexer_domain" {
  description = "Public hostname Caddy serves and requests a certificate for."
  type        = string
  default     = "indexer.mento.org"
}

variable "indexer_image_tag" {
  description = "Tag of the indexer image in this stack's Artifact Registry repository. Use the git commit SHA the image was built from."
  type        = string
}

variable "format_data_disk" {
  description = <<-EOT
    Lets the boot script create a filesystem on a blank data disk. Set true
    only for the first boot of a new disk, then back to false. With false, a
    blank disk keeps the stack down so the VM never serves an empty database
    as current data.
  EOT
  type        = bool
  default     = false
}

variable "runtime_env" {
  description = <<-EOT
    Indexer runtime environment in dotenv form: ENVIO_API_TOKEN,
    ENVIO_RPC_URL_<chainId>, ENVIO_RPC_FALLBACK_URL_<chainId>,
    ENVIO_PG_PASSWORD, HASURA_GRAPHQL_ADMIN_SECRET and any production
    overrides such as ENVIO_ORACLE_SNAPSHOT_RETENTION_DAYS. Supply it only
    through the operator's gitignored terraform.tfvars for an approved apply.
    The ephemeral value ends at secret_data_wo and is kept out of plan and
    state.
  EOT
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "runtime_env_version" {
  description = "Non-secret rotation counter. Raise it to write a new runtime_env version."
  type        = number
  default     = 1
}

variable "alert_emails" {
  description = "Addresses that receive the uptime check alert."
  type        = list(string)
}
