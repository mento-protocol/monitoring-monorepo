# Mento Monitoring Monorepo

Real-time monitoring infrastructure for Mento v3 on-chain pools — a multichain [Envio HyperIndex](https://docs.envio.dev/) indexer paired with a Next.js 16 + Plotly.js dashboard.

<!-- agent-context: title="Mento Monitoring Monorepo" status=active owner=eng canonical=true last_verified=2026-09-02 doc_type=reference scope=repo-wide review_interval_days=90 garden_lane=package-readmes-reference -->

**Live dashboard:** [monitoring.mento.org](https://monitoring.mento.org)

## Packages

| Package                                                                 | Description                                                                                                 |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`indexer-envio`](./indexer-envio/)                                     | Envio HyperIndex indexer — Celo, Monad, Polygon, and Ethereum reserve-yield data                            |
| [`ui-dashboard`](./ui-dashboard/)                                       | Next.js 16 + Plotly.js multi-chain dashboard — all chains shown together, network derived from the pool URL |
| [`metrics-bridge`](./metrics-bridge/)                                   | Hasura state, isolated NTT transfer observations and CEX/RPC peg observations → Prometheus metrics          |
| [`shared-config`](./shared-config/)                                     | Public `@mento-protocol/config` package for protocol metadata, thresholds, and shared ABIs                  |
| [`aegis`](./aegis/)                                                     | App Engine v2 alerting service + Aegis Grafana dashboards                                                   |
| [`integration-probes`](./integration-probes/)                           | Read-only DEX aggregator and cross-chain router probes → Upstash and dashboard                              |
| [`alerts-onchain-event-handler`](./alerts/infra/onchain-event-handler/) | QuickNode Safe multisig webhook events → Slack                                                              |
| [`alerts-oncall-announcer`](./alerts/infra/oncall-announcer/)           | Splunk On-Call rotations → Slack and the support-engineer usergroup                                         |
| [`governance-watchdog`](./governance-watchdog/)                         | Cloud Function watching Mento Governance events → Discord/Telegram (own GCP project)                        |

Bridge progression thresholds and timestamp precedence live in
`@mento-protocol/config/bridge-status`. The dashboard keeps presentation local.
`shared-config/bridge-thresholds.json` exposes the same seconds for rule tooling.
Zero, missing and non-finite timestamps are unknown. Negative epochs remain
usable; future timestamps produce negative ages and never imply a stuck transfer.

## Architecture

```text
 Celo / Monad / Polygon / Ethereum events (HyperSync / RPC)
                     │
                     ▼
          Envio HyperIndex (hosted, mento)
                     │
                     ▼
                Hasura GraphQL API ─────────► Next.js dashboard (Vercel)
                     │
                     └──────────────────────┐
 CEX order books ──────────────────────────┤
 RPC oracle conversion views ──────────────┴──► metrics-bridge (Cloud Run)
                                                   │
                                                   ▼
                                          Grafana Alloy / Cloud
```

`config.multichain.mainnet.yaml` configures a single Envio project (`mento`) for Celo Mainnet (42220), Monad Mainnet (143), Polygon Mainnet (137), and Ethereum reserve-yield events (1). Polygon is live at the static production endpoint after completing the normal deploy, sync verification, promotion, and producer checks. Pool IDs are namespaced as `{chainId}-{address}` to prevent cross-chain collisions. Ethereum reserve-yield indexing includes events plus a bounded sUSDS daily sampler every 600 Ethereum blocks from the v3 launch boundary; the historical every-block sUSDS heartbeat remains excluded from the hosted indexer.

`metrics-bridge` retains its indexed Hasura poller and owns an isolated peg
lifecycle. When the protected policy artifact is configured, that loop combines
indexed pool and trading-limit state with direct CEX order books and RPC oracle
conversion views before exporting bounded Prometheus gauges. Each due
configured-source poll also re-validates its authoritative exact pair and
publishes a bounded consecutive-absence streak; it never discovers or mutates
source topology. Asset onboarding, policy publication, producer and dashboard
proof, and protected rule activation are in
[`docs/notes/peg-monitoring-onboarding.md`](docs/notes/peg-monitoring-onboarding.md).
The dashboard reads current decisions through its same-origin
`/api/peg-monitoring` route. Separate server-only routes read peg history and
alert state from Grafana Cloud. A history failure does not replace or block the
current decision package.

**Static production endpoint:** `https://indexer.hyperindex.xyz/2f3dd15/v1/graphql`

## Networks

| Network       | Chain ID | Status                                                                              |
| ------------- | -------- | ----------------------------------------------------------------------------------- |
| Celo Mainnet  | 42220    | Live in the production multichain indexer                                           |
| Monad Mainnet | 143      | Live in the production multichain indexer                                           |
| Polygon       | 137      | Live in the production multichain indexer                                           |
| Ethereum      | 1        | Live in the production multichain indexer — reserve-yield events + bounded samplers |
| Celo Sepolia  | 11142220 | Hosted dashboard support is opt-in via testnet env vars                             |
| Monad Testnet | 10143    | Hosted dashboard support is opt-in via testnet env vars                             |
| Polygon Amoy  | 80002    | Hosted dashboard support is opt-in via testnet env vars                             |

The canonical Polygon contract, dashboard, alert-condition, deferral, and
production-cutover matrix is
[`docs/notes/polygon-monitoring.md`](./docs/notes/polygon-monitoring.md).

## Getting Started

### Prerequisites

- Node.js 24 LTS
- [pnpm](https://pnpm.io/) 11.x
- Docker (for local indexer dev — runs Postgres + Hasura)

### Install

From a trusted canonical clone or worktree, use the setup script for workspace
dependencies, lifecycle hooks, Playwright, and Envio codegen. See the
[bootstrap trust boundary](./docs/notes/worktree-and-web-setup.md#bootstrap-trust-boundary).

```bash
./scripts/setup.sh
```

When creating worktrees through Worktrunk (`wt switch --create` / `wt switch
-c`), the committed `.config/wt.toml` runs this setup script automatically as a
blocking `pre-start` hook before any launch command configured with `-x`
starts.

For a Codex Cloud environment, configure the environment setup script to run:

```bash
./scripts/bootstrap/codex-cloud-setup.sh
```

Also configure the optional maintenance script for cached container resumes:

```bash
./scripts/bootstrap/codex-cloud-maintenance.sh
```

These scripts perform the frozen install, Envio codegen, context checks, and
cached-container maintenance. Normal delivery uses the direct author checks,
bound `agent:closeout-review`, and verifier flow in
[PR operating card](./docs/notes/pr-operating-card.md) steps 3-4. Keep browser
and runtime evidence separate.

After checkout in a cached container, maintenance refreshes `origin/main`, syncs
the branch lockfile with `pnpm install --frozen-lockfile --prefer-offline`,
installs the branch's Playwright Chromium revision, regenerates Envio types,
and validates agent context. A failed browser download stops maintenance.

If you install manually, verify the dashboard can resolve its Sentry package
after `pnpm install`:

```bash
pnpm install
pnpm --filter @mento-protocol/ui-dashboard exec node -e "require.resolve('@sentry/nextjs/package.json')"
```

> **Supply-chain gate:** `pnpm-workspace.yaml` sets `minimumReleaseAge: 4320`
> (3 days), so pnpm refuses to resolve registry versions younger than 3
> days. Frozen-lockfile installs also verify new lockfile entries against this
> policy. If you hit `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` or
> `ERR_PNPM_PACKAGE_TOO_YOUNG` during an install or update, pin to a slightly
> older version or wait out the gate. For urgent CVE patches that need a
> brand-new release immediately, add a narrow, reviewed
> `minimumReleaseAgeExclude` entry and override lockfile generation by appending
> `--config.minimumReleaseAge=0` to the failing command (e.g.
> `pnpm add --config.minimumReleaseAge=0 <pkg>` or
> `pnpm update --config.minimumReleaseAge=0 <pkg>`). `@mento-protocol/*`
> is exempted so our own releases install same-day.

### Run the Indexer (local)

```bash
# Multichain mainnet (Ethereum reserve yield + Celo + Monad + Polygon) — default
pnpm indexer:codegen && pnpm indexer:dev

# Multichain testnet (Celo Sepolia + Monad Testnet + Polygon Amoy)
pnpm indexer:testnet:codegen && pnpm indexer:testnet:dev
```

### Run the Dashboard

```bash
pnpm dashboard:codegen
pnpm dashboard:dev
```

The dashboard dev script defaults to the live production Envio GraphQL endpoint
when `NEXT_PUBLIC_HASURA_URL` is unset, so fresh git worktrees use live
production data without copying `.env.local`. Set `NEXT_PUBLIC_HASURA_URL` explicitly
only when you need a non-prod endpoint.

For deterministic browser review, run the dashboard package directly on a fixed
port and verify both auth states when the UI differs for signed-in users:

```bash
cd ui-dashboard
AUTH_SECRET=local-dev-dashboard-auth-secret-do-not-use-in-prod \
AUTH_GOOGLE_ID=local-dev-google-id \
AUTH_GOOGLE_SECRET=local-dev-google-secret \
pnpm dev --hostname 127.0.0.1 --port 3210
```

Open <http://127.0.0.1:3210>. Use no Auth.js session cookie for logged-out
checks. To simulate a signed-in `@mentolabs.xyz` user locally, mint an
`authjs.session-token` with `next-auth/jwt` using the same `AUTH_SECRET`; the
exact agent workflow lives in
[`docs/notes/dashboard-verification.md`](./docs/notes/dashboard-verification.md).

### Run Aegis

```bash
pnpm aegis:dev
pnpm aegis:typecheck
pnpm aegis:test
```

Aegis remains the NestJS App Engine service in `mento-monitoring`; the monorepo
operator interface is the root `pnpm aegis:*` command family.

### Dashboard Browser Tests

```bash
pnpm --filter @mento-protocol/ui-dashboard test:browser
```

The browser suite starts the Next.js app with a local GraphQL fixture server so
it can exercise routing, focus, hydration, and degraded query states without
hitting hosted Hasura/Envio. The setup script attempts to install Playwright
Chromium. If a fresh checkout still lacks it, install it once with
`pnpm --filter @mento-protocol/ui-dashboard exec playwright install chromium`.

### Targeted Mutation Baseline

```bash
pnpm indexer:mutation:canary
pnpm indexer:mutation
pnpm dashboard:mutation:canary
pnpm dashboard:mutation
pnpm bridge:mutation:canary
pnpm bridge:mutation
```

These run the non-required StrykerJS baselines for targeted indexer, dashboard,
and metrics-bridge pure logic. Each `:canary` command mutates a fixture whose
every mutant its own test kills, so it fails only when the harness stops
activating mutants — run it first to tell a broken harness from weak tests. See
[`docs/mutation-testing.md`](./docs/mutation-testing.md) for scope, runtime,
score, and survivor classification.

For unused-code discovery across all packages (report-only, doesn't exit non-zero), run:

```bash
pnpm code-health:knip:report
```

For a strict run that fails on unused files / unlisted deps (the same gate CI runs):

```bash
pnpm code-health:knip
```

## Environment Variables

### Indexer

Create `indexer-envio/.env` from `indexer-envio/.env.example`:

| Variable                                   | Description                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `ENVIO_RPC_URL_42220`                      | Celo Mainnet primary RPC endpoint                                                                              |
| `ENVIO_RPC_URL_1`                          | Archive-capable Ethereum RPC for reserve-yield event replay                                                    |
| `ENVIO_RPC_URL_143`                        | Monad Mainnet primary RPC endpoint                                                                             |
| `ENVIO_RPC_URL_137`                        | Polygon Mainnet primary RPC endpoint                                                                           |
| `ENVIO_RPC_URL_80002`                      | Polygon Amoy primary RPC endpoint                                                                              |
| `ENVIO_RPC_FALLBACK_URL_<chainId>`         | (optional) per-chain fallback RPC for archive-depth + rate-limit failover (see `indexer-envio/README.md`)      |
| `ENVIO_START_BLOCK_CELO`                   | Celo start block (default: 60664500)                                                                           |
| `ENVIO_START_BLOCK_MONAD`                  | Monad start block (default: 60710000)                                                                          |
| `ENVIO_START_BLOCK_POLYGON`                | Polygon start block (default: 90273661)                                                                        |
| `ENVIO_START_BLOCK_POLYGON_AMOY`           | Polygon Amoy start block (default: 37555761)                                                                   |
| `ENVIO_START_BLOCK_ETHEREUM_RESERVE_YIELD` | Ethereum reserve-yield start block (default: 19111760)                                                         |
| `INDEXER_PERF`                             | Optional indexer sync profiler; set to `1` to log handler/effect/entity counters during local or debug replays |
| `INDEXER_PERF_LOG_INTERVAL_EVENTS`         | Optional profiler log interval in processed handler calls (default: 10000)                                     |

### Dashboard

| Variable                                   | Description                                                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLE_EXPERIMENTAL_COREPACK`             | Vercel Corepack opt-in so hosted builds honor the repo `packageManager` pnpm version (Terraform-managed)                                 |
| `NEXT_PUBLIC_HASURA_URL`                   | Prod Envio GraphQL endpoint (shared by Celo, Monad, Polygon, and Ethereum reserve-yield data)                                            |
| `METRICS_BRIDGE_URL`                       | Server-only HTTPS Metrics Bridge origin for the validated `/api/peg-monitoring` proxy and the peg-monitoring OG card (Terraform-managed) |
| `NEXT_PUBLIC_HASURA_URL_TESTNET`           | Optional shared Monad Testnet + Polygon Amoy Envio GraphQL endpoint                                                                      |
| `NEXT_PUBLIC_HASURA_URL_CELO_SEPOLIA`      | Optional Celo Sepolia Envio GraphQL endpoint                                                                                             |
| `NEXT_PUBLIC_RPC_URL_POLYGON_MAINNET`      | Optional Polygon RPC override (default: `https://polygon.drpc.org`)                                                                      |
| `NEXT_PUBLIC_RPC_URL_POLYGON_AMOY`         | Optional Polygon Amoy RPC override (default: `https://polygon-amoy.drpc.org`)                                                            |
| `NEXT_PUBLIC_EXPLORER_URL_POLYGON_MAINNET` | Optional Polygon explorer-base override (default: `https://polygonscan.com`)                                                             |
| `NEXT_PUBLIC_EXPLORER_URL_POLYGON_AMOY`    | Optional Polygon Amoy explorer-base override (default: `https://amoy.polygonscan.com`)                                                   |
| `NEXT_PUBLIC_SHOW_TESTNET_NETWORKS`        | Set to `true` with the per-testnet endpoint URL to show hosted testnet networks                                                          |
| `NEXT_PUBLIC_SWR_CACHE_BUILD_SALT`         | Auto-set from Vercel deployment/commit; invalidates the bounded client cache (`dev` locally)                                             |
| `HASURA_SECRET_CELO_SEPOLIA_LOCAL`         | Optional server-only admin secret for `/api/hasura/celo-sepolia-local` proxy                                                             |
| `HASURA_SECRET_CELO_MAINNET_LOCAL`         | Optional server-only admin secret for `/api/hasura/celo-mainnet-local` proxy                                                             |
| `HASURA_UPSTREAM_URL_CELO_SEPOLIA_LOCAL`   | Optional upstream URL override for local sepolia Hasura proxy (default `http://localhost:8080/v1/graphql`)                               |
| `HASURA_UPSTREAM_URL_CELO_MAINNET_LOCAL`   | Optional upstream URL override for local mainnet Hasura proxy (default `http://localhost:8080/v1/graphql`)                               |
| `UPSTASH_REDIS_REST_URL`                   | Address labels storage (Upstash Redis)                                                                                                   |
| `UPSTASH_REDIS_REST_TOKEN`                 | Address labels Redis auth token                                                                                                          |
| `GRAFANA_QUERY_URL`                        | Server-only Grafana Cloud origin for peg history and alert state history (Terraform-managed)                                             |
| `GRAFANA_QUERY_TOKEN`                      | Server-only Grafana Viewer service-account token for those reads (Terraform-managed)                                                     |
| `AUTH_SECRET`                              | Auth.js JWT secret; required for local simulated login and real OAuth sessions                                                           |
| `AUTH_GOOGLE_ID`                           | Google OAuth client id; non-empty placeholder is enough for local simulated login                                                        |
| `AUTH_GOOGLE_SECRET`                       | Google OAuth client secret; non-empty placeholder is enough for local simulated login                                                    |
| `BLOB_STORE_ID`                            | Vercel Blob OIDC store id for daily label backups (set by the Vercel store integration)                                                  |
| `BLOB_WEBHOOK_PUBLIC_KEY`                  | Vercel Blob OIDC public key (set by the Vercel store integration)                                                                        |

### Integration Probes

| Variable                        | Description                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `INTEGRATION_PROBES_HASURA_URL` | Optional override for the pool-discovery GraphQL endpoint                                   |
| `LIFI_API_KEY`                  | LI.FI/Jumper quote API key; probes return `needs_key` without it                            |
| `FLYTRADE_API_KEY`              | Optional Fly.trade (Magpie) API key for authenticated Fly follow-up requests                |
| `OPENOCEAN_API_KEY`             | Optional OpenOcean Pro quote API key                                                        |
| `ZEROX_API_KEY`                 | Optional 0x quote API key                                                                   |
| `ONEINCH_API_KEY`               | Optional 1inch quote API key                                                                |
| `SQUID_INTEGRATOR_ID`           | Squid integrator id; probes return `needs_key` without it                                   |
| `SQUID_CELO_RPC_URL`            | Optional Celo RPC override for Squid Uniswap-liquidity discovery sizing (defaults to Forno) |
| `SOCKET_API_KEY`                | Optional Socket quote API key                                                               |

Production env vars are managed by Terraform except the Blob OIDC variables, which are managed by the Vercel store integration. See [`terraform/`](./terraform/).

## Deployment

### Indexer → Envio Hosted

Push to the `envio` branch to trigger a hosted reindex:

```bash
COMMIT=$(git rev-parse HEAD)
pnpm deploy:indexer
pnpm deploy:indexer:status "$COMMIT" --watch --compact
pnpm deploy:indexer:logs "$COMMIT" --build
pnpm deploy:indexer:logs "$COMMIT" --errors-only --since 2h
pnpm deploy:indexer:perf "$COMMIT"
pnpm deploy:indexer:verify "$COMMIT"
pnpm deploy:indexer:promote "$COMMIT"
# After the full five-minute propagation window:
pnpm deploy:indexer:verify "$COMMIT" --prod
```

The status watcher only proves a deployment caught up. Promotion additionally
requires `deploy:indexer:verify` to pass core rows, sUSDS post-launch sampler
progress/freshness, Polygon replay semantics, and the exact immutable sUSDS
launch baseline when the target commit schema declares it. The verifier reads
the target schema from that exact commit and uses the baseline entity as the
sUSDS sampler capability marker. New schemas prove heartbeat freshness through
`SusdsYieldSamplerProgress`; an older schema can use the latest daily row only
when its exact sUSDS handler has no event-time snapshot writer. A legacy rollback
schema without the launch marker skips all sampler-only probes and checks. An
unreadable or inconsistent target schema or legacy handler fails closed and
retains the strict sampler requirements.
`--allow-syncing` never waives the remaining data-integrity checks.

For an agent-operated production rollout, use the repo's `/deploy-indexer`
skill: it also captures the prior production commit, confirms promotion, waits
for endpoint propagation, verifies the static production endpoint and affected
application API, and then verifies the dashboard and browser console. After a
pre-merge `/deploy-indexer --no-promote`, finish a tree-matching candidate with
an explicitly authorized `/deploy-indexer --resume-preload <commit>`; do not
use the bare promote command as a shortcut.

If a promotion turns out bad, roll back with
`pnpm deploy:indexer:rollback <last-good-sha>`; a still-registered target
must pass `pnpm deploy:indexer:verify <last-good-sha>` first - see
[docs/deployment.md](./docs/deployment.md#rollback-a-bad-promotion).

The `mento` project on [Envio Cloud](https://envio.dev/app/mento-protocol/mento)
watches this branch. Envio registers deployments under short commit hashes and
can lag the Git push by several minutes, so use the explicit commit form while
babysitting a new deploy.

### Aegis → App Engine

```bash
pnpm aegis:build
pnpm aegis:typecheck
pnpm aegis:deploy   # builds, prunes old versions, stages a locked App Engine app, then deploys to mento-monitoring
pnpm aegis:logs
```

Grafana Alloy deploys from the same project under the existing `grafana-agent`
service/command names. Platform Terraform accepts its three values as
sensitive, ephemeral inputs and writes them through Google provider 6.50.x
write-only arguments. Its App Engine service pins the dedicated
`grafana-agent-runtime` service account.

```bash
pnpm aegis:agent:preflight -- --static-only
pnpm aegis:agent:test
pnpm aegis:agent:deploy
```

The deploy wrapper requires clean current `main`, checks the latest secret
versions and exact IAM contract, and submits an immutable commit snapshot
through a dedicated builder with no secret access. It verifies the new
version's identity and live zero-traffic allocation, assigns 100% traffic
atomically, then uses a stop-before-start handoff to prevent duplicate
collectors. The handoff leaves a temporary collection gap until the new version
activates or the wrapper rolls back. Terraform's write-only Secret Manager
versions are the only authorized bootstrap and rotation path under ADR 0030.
Follow
[`aegis/grafana-agent/README.md`](./aegis/grafana-agent/README.md).

The Aegis dashboard lives in `aegis/terraform` and keeps the existing GCS
backend prefix `aegis`; the Aegis service-health alert rules moved to
`alerts/rules/rules-aegis-service.tf` (issue #706):

```bash
pnpm aegis:tf:init
pnpm aegis:tf:plan
# Apply runs in CI on merge to main (.github/workflows/aegis-terraform.yml),
# gated by the `production-infra` GitHub Environment required-reviewer rule.
```

Protocol Grafana alert rules and global Grafana routing live in
`alerts/rules`; event-driven Slack/Sentry/QuickNode delivery lives in
`alerts/infra`, including the Splunk On-Call rotation announcer.
`terraform.stacks.json` and [docs/terraform.md](./docs/terraform.md)
are the stack registry and operator overview. Never run Terraform apply without
reviewing the plan first.

### Dashboard → Vercel

Every push to `main` that touches `ui-dashboard/` auto-deploys to [monitoring.mento.org](https://monitoring.mento.org).

Infrastructure (Vercel project, env vars, Upstash Redis, GCP project shape, CI
WIF/IAM, Metrics Bridge Cloud Run shape, and Aegis bootstrap resources) is
managed by the `platform` Terraform stack:

```bash
pnpm tf list        # show all registered Terraform stacks
pnpm infra:plan     # preview platform changes
pnpm infra:apply -- -auto-approve # apply after explicit human approval
```

The platform wrapper creates a private temporary plan, checks the actual plan
against the Metrics Bridge rollout mode, and applies those exact bytes. It
deletes the plan after the command. The `-auto-approve` flag acknowledges the
prior human approval; the wrapper consumes it instead of asking Terraform to
create another plan after its check. The earlier `pnpm infra:plan` is a separate
preflight, not the plan later applied; the final apply plan receives exact
machine checks, not exact human review.

Aggregator integration snapshots are produced by the scheduled
`Integration Probes` GitHub Actions workflow and rendered at
`/integrations`. Chain statuses are `pass` only for full active USDm hub-pair
coverage and `partial` when some pair directions pass but others still lack
Mento v3 address evidence. Aggregator rows also include a 30d public volume
signal when a stable source such as DefiLlama exposes one; the signal is context,
not a health gate. Run the same quote-only check manually with:

```bash
pnpm integrations:probe
pnpm integrations:probe --write-upstash
pnpm integrations:probe --adapter openocean,relay --chain 42220 --pair-limit 1 --output .tmp/integration-probe-smoke.json
```

## Contract Addresses

Sourced from the published [`@mento-protocol/contracts`](https://www.npmjs.com/package/@mento-protocol/contracts) npm package. The active treb deployment namespace per chain is declared in [`shared-config/deployment-namespaces.json`](./shared-config/deployment-namespaces.json).

## Key Files

| What                         | Where                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------- |
| Indexer schema               | `indexer-envio/schema.graphql`                                                   |
| Event handlers               | `indexer-envio/src/EventHandlers.ts`                                             |
| Pool ID helpers              | `indexer-envio/src/helpers.ts`                                                   |
| Multichain config            | `indexer-envio/config.multichain.mainnet.yaml`                                   |
| Indexer deployment reference | `indexer-envio/STATUS.md`                                                        |
| Dashboard app                | `ui-dashboard/src/app/`                                                          |
| Network defs                 | `ui-dashboard/src/lib/networks.ts`                                               |
| GraphQL queries              | `ui-dashboard/src/lib/queries.ts` (barrel) + `ui-dashboard/src/lib/queries/*.ts` |
| Dashboard GraphQL types      | `ui-dashboard/src/lib/__generated__/graphql.ts`                                  |
| Terraform infrastructure     | `terraform/`                                                                     |

## Documentation

- [`docs/README.md`](./docs/README.md) — Generated catalog of every unique documentation surface, grouped by gardening lane and authority
- [`docs/context-standards.md`](./docs/context-standards.md) — Canonical versus historical context and metadata rules
- [`docs/adr/README.md`](./docs/adr/README.md) — Architecture decision index and lifecycle
- [`docs/deployment.md`](./docs/deployment.md) — Deployment guide

## License

[GNU General Public License v3.0 only](./LICENSE)
