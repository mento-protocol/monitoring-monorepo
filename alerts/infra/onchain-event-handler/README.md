<!-- agent-context: title="On-chain Event Handler Module" status=active owner=eng canonical=true last_verified=2026-10-21 doc_type=runbook scope=alerts/infra/onchain-event-handler review_interval_days=90 garden_lane=operator-runbooks -->

# On-chain Event Handler Module

Terraform module and Node.js 24 Cloud Function that verify QuickNode webhook
payloads and route Safe multisig and pool LP-withdrawal events to Slack.

## Ownership and configuration

The parent [`alerts/infra`](../README.md) stack owns the GCP project, APIs,
service accounts, function, secrets, and deployment. Do not instantiate or
deploy this nested module independently. Its current wiring lives in
[`../main.tf`](../main.tf), with the maintained input and output contracts in
[`variables.tf`](variables.tf) and [`outputs.tf`](outputs.tf).

The parent stack configures Celo, Ethereum, and Polygon. Safe Wallet links use each
network's EIP-3770 short name (`celo`, `eth`, and `matic`), which intentionally
differs from the internal `ethereum` and `polygon` chain keys.

## Runtime behavior

- The public HTTP endpoint accepts QuickNode delivery; HMAC verification,
  timestamp replay protection, and configured chain/address checks authenticate
  each payload.
- All 17 Safe events in [`src/safe-abi.json`](src/safe-abi.json) are supported.
  Eight security events route to the alerts channel and nine operational events
  route to the events channel; [`src/constants.ts`](src/constants.ts) owns that
  classification.
- One malformed or failed event does not abort the rest of a webhook batch.
- The function uses the same private GCS bucket for replay nonces and
  dead-lettered Slack payloads.
- The Polygon listener forwards `Burn` candidates for every configured pool watch. The
  listener remains configured when no Polygon Safe is present. The
  public handler only stages each event key in a candidate GCS bucket;
  its runtime identity cannot access the separate private delivery-state bucket.
  The private retry worker reads candidate names but never trusts candidate
  contents or states; it matches the watch ID to its own configuration before
  querying the Polygon receipt. Only a successful receipt with the watched wallet's
  LP-token transfer to the pool (one or more consecutive same-receipt transfers
  may sum to the burned amount), the matching LP burn, and the exact pool Burn
  can post to the configured `#alerts-pools` channel ID. Router/beneficiary
  fields are not ownership evidence; a same-transaction swap is allowed. A
  partial or interleaved watched-wallet transfer pages for inspection rather
  than silently ignoring the Burn. Transfers in earlier transactions cannot
  prove ownership of a later Burn from this receipt alone.
- A separate private function, invoked by Cloud Scheduler each minute, proves
  candidate keys and retries pending delivery records. Normal delivery can lag staging
  by one Scheduler interval plus processing time. GCS generation preconditions and a lease
  limit concurrent sends. Every attempt uses the same `client_msg_id`; Slack
  acceptance and GCS completion are not atomic, so a timeout or failed state
  update can still duplicate the message. The worker persists a scan cursor
  between bounded runs and pages `#alerts-infra` when historical volume delays
  a complete scan. After durable staging, retries continue until delivery, a
  negative receipt proof, or 365-day retention; a backlog that cannot drain
  before expiry needs operator backfill. If GCS cannot stage an event
  before QuickNode's signed retries expire, use Polygon logs for operator
  backfill. Retry function errors page through the on-chain infrastructure
  alert. A separate Scheduler attempt alert pages `#alerts-infra` when OIDC,
  IAM, timeout, or target failures prevent the retry function from logging.
- The pool route uses `POOL_LIQUIDITY_CANDIDATE_BUCKET`, `POOL_LIQUIDITY_DELIVERY_BUCKET`, `POOL_LIQUIDITY_WATCHES`, and `POOL_ALERT_CHANNEL_ID` from
  Terraform; `RPC_URL_137` is the reviewed Polygon full-node RPC input
  (default `https://polygon.drpc.org`). These are not secrets. Confirm
  the bot's membership in the exact channel with the trusted Gateway's
  allowlisted read-only Slack channel/membership proof before activation.

## Validate and deploy

From the repository root, run the handler checks and the parent-stack plan:

```bash
pnpm --filter @mento-protocol/alerts-onchain-event-handler lint
pnpm --filter @mento-protocol/alerts-onchain-event-handler typecheck
pnpm --filter @mento-protocol/alerts-onchain-event-handler knip
pnpm --filter @mento-protocol/alerts-onchain-event-handler test:coverage
pnpm --filter @mento-protocol/alerts-onchain-event-handler build:event-hashes
pnpm alerts:infra:plan
```

`build:event-hashes` regenerates
`alerts/infra/onchain-event-listeners/event-hashes.json`; it is not a read-only
check. When the ABI is not meant to change, follow it with
`git diff --exit-code -- alerts/infra/onchain-event-listeners/event-hashes.json`.
For an intentional ABI change, review and commit the regenerated file.

Terraform archives the TypeScript source and package-local lockfile while
excluding `dist/`, tests, Terraform files, local environment files, and
`node_modules`. Cloud Build installs from that lockfile, compiles the source,
and emits `dist/safe-abi.json`. A local `dist/` build is useful for development
but is not a deployment input.

Open a PR and review its plan. After merge, the apply runs through
`.github/workflows/alerts-infra.yml` behind the `production-infra` approval
gate. Both the public webhook and private retry function must use the same
reviewed source revision; there is no direct single-function deploy command.
Never run a local production-stack apply. The targeted `generate:env`
provisioner below is the sole documented local-development exception and still
requires explicit approval.

Both functions roll source, ordinary configuration, and numeric secret versions
in place, behind the same URL. Their `prevent_destroy` guards reject a plan
that would delete or replace them; do not remove a guard to clear a failed
deployment. A required replacement needs a separate reviewed maintenance plan
that restores the endpoint and its invoker grants and verifies IAM propagation.
For the retry function, it also pauses and resumes Scheduler. For the public
function, it also recreates every QuickNode webhook and checks the gap for
missed Safe events. Keep the invoker bindings attached during ordinary revision
updates: a `replace_triggered_by` on the function also fires on in-place
updates.

A plan for a handler change must show `updated in-place` for both functions and
no `onchain_event_listeners` changes. Only a change to a webhook's own inputs,
such as a new Safe or a regenerated `event-hashes.json`, still replaces webhooks;
the [listener runbook](../onchain-event-listeners/README.md#update-and-state-behavior)
lists them.
Type declarations (`*.d.ts`) are not deployed, and changing only those plans no
change. `pnpm tf validate alerts-delivery` runs
[`../onchain-handler-rollout.tftest.hcl`](../onchain-handler-rollout.tftest.hcl),
which checks this behavior against mock providers.

Terraform apply success alone does not prove retry delivery is healthy. After
the gated apply, verify a naturally scheduled attempt **starting after apply
completion** returns HTTP 200 and check for application errors. Do not force a
retry as a health probe: it can post real alerts and mutate delivery state.
Inspect pending records in the private delivery bucket separately; HTTP 200
does not prove a fully drained backlog when the scan budget is reached. Keep
the deployment unverified if logs or record state cannot be read.

After the gated deploy, obtain the function URL from the stack output and
confirm that an unsigned request is rejected:

```bash
FUNCTION_URL=$(terraform -chdir=alerts/infra output -json google_cloud | jq -r .cloud_function_url)
curl -X POST "$FUNCTION_URL" # expected: 401
```

## Local development

The package is a standalone Cloud Build source root with its own lockfile:

```bash
cd alerts/infra/onchain-event-handler
pnpm install --frozen-lockfile --lockfile-dir .
pnpm run dev
```

After explicit approval for the targeted Terraform state mutation,
`pnpm run generate:env` regenerates `.env` through the provisioner. The file
contains `GCP_PROJECT_ID`, `MULTISIG_CONFIG`, `SLACK_BOT_TOKEN`,
`SLACK_CHANNEL_ALERTS`, `SLACK_CHANNEL_EVENTS`, `QUICKNODE_SIGNING_SECRET`,
`QUICKNODE_REPLAY_BUCKET`, `POOL_LIQUIDITY_WATCHES`, `POOL_LIQUIDITY_CANDIDATE_BUCKET`, `POOL_LIQUIDITY_DELIVERY_BUCKET`,
`POOL_ALERT_CHANNEL_ID`, `RPC_URL_137`, and `SUPPORTED_CHAINS`. The two bucket
names are local placeholders; set both pool buckets to disposable development
buckets before testing delivery, never the production audit trail. The runtime configuration
parser requires the multisig, signing-secret, and Slack values. Production also
needs the replay bucket for nonce reservation and dead-letter storage; local
development bypasses replay protection. `GCP_PROJECT_ID` and `SUPPORTED_CHAINS`
are generated but are not read by the current handler code.

The local function listens on `http://localhost:8080/` by default. Set `PORT`
to use another port.

## Dead-lettering and redrive

An event is written under the bucket's `dead-letter/` prefix when Slack retries
are exhausted, its chain lookup fails, or the processing budget expires before
delivery completes. That includes the events of the same batch the handler had
not started yet. If the handler could not tell which chain an event came from,
the saved message names the possible chains instead of the full details. The
writes for events without a finished message share a 5-second limit; a write that misses it logs `Dead-letter write
failed` with the transaction hash. Both cases are covered by the on-chain
handler monitoring policies in [`../monitoring.tf`](../monitoring.tf).

A redrive can repeat an alert, because a Safe transaction and its
`ExecutionSuccess` event are saved separately when neither was delivered.

With explicit approval, run `pnpm deadletter:redrive` from the repository root.
It requires `QUICKNODE_REPLAY_BUCKET`, `SLACK_BOT_TOKEN`, and an authenticated
`gcloud` session; it reposts payloads to Slack and then moves the GCS objects to
`dead-letter/done/`. Because the command sends messages and archives objects,
never use it as a read-only diagnostic.

## Troubleshooting

- **401 response:** verify the configured QuickNode signing secret and webhook
  signature, without printing either value.
- **No webhook deliveries:** compare the function URL with the parent listener
  configuration and inspect logs with
  `pnpm --filter @mento-protocol/alerts-onchain-event-handler logs`.
- **Deployment failure:** inspect the parent stack plan and Cloud Build logs.
  API enablement and IAM belong to the parent Terraform stack; do not repair
  them manually.
