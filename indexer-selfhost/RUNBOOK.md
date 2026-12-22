---
title: Self-hosted Indexer Runbook
status: active
owner: eng
canonical: true
last_verified: 2026-12-22
doc_type: runbook
scope: terraform/infra
review_interval_days: 90
garden_lane: operator-runbooks
---

# Self-hosted Indexer Runbook

How to operate the production Envio indexer on the `envio-indexer` VM in
`mento-monitoring` ([ADR 0114](../docs/adr/0114-self-hosted-envio-indexer.md)).
The `indexer-selfhost` Terraform stack owns the VM, data disk, snapshots,
static IP, firewall, runtime secret, image registry and uptime check.

Every `terraform apply` needs explicit human approval. Plan first
([`docs/terraform.md`](../docs/terraform.md)).

## Reach the VM

SSH works only through IAP. Project Owners have the access it needs; anyone
else needs IAP-secured Tunnel User and OS Admin Login on the VM, and Service
Account User on `indexer-vm`.

```bash
gcloud compute ssh envio-indexer --project mento-monitoring \
  --zone europe-west1-b --tunnel-through-iap
```

The stack lives in `/opt/indexer`. Check it:

```bash
cd /opt/indexer
sudo docker compose ps
sudo docker compose logs --tail 200 indexer
```

Postgres data, the Envio effect cache and Caddy's certificates sit on the data
disk at `/var/lib/postgresql`. Confirm it is mounted before anything else:
`mountpoint /var/lib/postgresql`.

## First bring-up

1. Put the runtime values in the gitignored
   `indexer-selfhost/terraform/terraform.tfvars`: `runtime_env` (dotenv form,
   see the variable description), `indexer_image_tag` (the commit SHA you will
   build) and `alert_emails`. Set `format_data_disk = true` for this first
   boot only. `ENVIO_PG_PASSWORD` must be URL-safe, for example
   `openssl rand -hex 32`, because Hasura's database URL embeds it.

   Copy each `ENVIO_RPC_URL_<chainId>` and `ENVIO_RPC_FALLBACK_URL_<chainId>`
   that the hosted deployment sets in Envio Cloud. Without them the indexer
   falls back to public RPCs. Ethereum's has no historical state, so the first
   sync stalls at the first reserve-yield read, and every other chain stops
   with it. A replacement RPC needs archive state and room for the sync's
   bursts of batched reads: a free Infura key was rate-limited within seconds.

2. Plan and, after approval, apply:

   ```bash
   pnpm tf plan indexer-selfhost
   pnpm tf apply indexer-selfhost
   ```

   This creates the registry, the build identity and the VM. The first boot
   formats the data disk, then stops at the image pull because no image
   exists yet.

3. Plan and, after approval, apply the platform stack from a clean `main`:

   ```bash
   pnpm tf plan platform
   pnpm tf apply platform
   ```

   This lets `indexer-builder` read the Cloud Build source staging bucket and
   gives `gcp_dev_members` Service Account User on it. It fails until step 2
   has created the account.

4. Build the image (Build an image, below) at the commit from step 1.
5. On the VM, rerun the boot sequence (Restart, below). It pulls the image and
   starts the stack, and the indexer begins its first full sync.
6. Send the `static_ip` output to the GoDaddy owner for the
   `indexer.mento.org` A record. Caddy gets its certificate once the record
   resolves.
7. Set `format_data_disk = false` and apply again. With `false`, a blank data
   disk keeps the stack down instead of serving an empty database.

## Build an image

From a clean checkout of the commit to deploy:

```bash
scripts/deploy/deploy-selfhost-image.sh
```

It uploads the source through the Cloud Build source staging bucket
([ADR 0053](../docs/adr/0053-explicit-deployment-source-staging.md)) and
builds `indexer-envio/Dockerfile` as `indexer-builder`, which
[`indexer-envio/cloudbuild.yaml`](../indexer-envio/cloudbuild.yaml) pins. The
image is tagged with the full commit SHA, the value `indexer_image_tag` takes.
You need Cloud Build Editor, the staging-bucket upload grant and Service
Account User on `indexer-builder`; the platform stack gives all three to
`gcp_dev_members`. A build changes nothing on the VM.

## Restart

Restart one service:

```bash
cd /opt/indexer && sudo docker compose restart indexer
```

Rerun the whole boot sequence. It rewrites `compose.yaml`, `Caddyfile` and
`.env` from instance metadata and Secret Manager, then runs `up -d`:

```bash
sudo google_metadata_script_runner startup
```

## Deploy a new version by hand

Use this only for a change that keeps `schema.graphql` and the envio version.
Those changes need a full reindex, which waits for the blue/green deploy flow.

1. Build the image at the commit to deploy (Build an image, above).
2. Set `indexer_image_tag` to that commit SHA, then plan and apply the
   `indexer-selfhost` stack. The new image reaches instance metadata without
   replacing the VM.
3. On the VM, rerun the boot sequence (Restart, above). It pulls the new image
   and recreates the indexer container.
4. Check the public endpoint returns `_meta` for every chain. A chain is
   synced once `readyAt` is set:

   ```bash
   curl -fsS https://indexer.mento.org/v1/graphql \
     -H 'content-type: application/json' \
     -d '{"query":"{ _meta(order_by: {chainId: asc}) { chainId readyAt startBlock } }"}'
   ```

## Change a secret

Edit `runtime_env` in the gitignored `terraform.tfvars`, raise
`runtime_env_version` by one, then plan and apply. Rerun the boot sequence on
the VM so `.env` picks up the new version.

## Roll back to the hosted indexer

Consumers read the platform stack's `hasura_url`. Set its default in
[`terraform/variables.tf`](../terraform/variables.tf) back to the hosted
endpoint, then run `pnpm infra:plan` and, after approval, `pnpm infra:apply`.
That updates the dashboard, metrics-bridge and integration-probes together.
The hosted indexer stays live until the decommission step, so rollback needs
no resync.

## Known gaps

- The only alert is the uptime check on `/v1/graphql`. Hasura answers it from
  Postgres, so a crashed or stalled indexer shows as stale data on the
  dashboard, not as a page.
- The public endpoint has no per-caller rate limit: Hasura CE has none, and
  the stock Caddy image has no rate-limit module. The 10-second statement
  timeout and the 1,000-row cap bound each query, not how many arrive.
- Hourly snapshots run, but no restore has been tested.
