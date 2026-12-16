output "static_ip" {
  description = "Address for the GoDaddy A record of the indexer domain."
  value       = google_compute_address.indexer.address
}

output "indexer_image" {
  description = "Image the VM runs."
  value       = local.indexer_image
}

output "graphql_url" {
  description = "Public GraphQL endpoint. The platform stack's hasura_url takes this value at cutover."
  value       = "https://${var.indexer_domain}/v1/graphql"
}

output "builder_service_account" {
  description = "Cloud Build executor for indexer images."
  value       = google_service_account.builder.email
}
