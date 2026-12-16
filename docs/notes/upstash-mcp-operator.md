---
title: Upstash MCP operator setup
status: active
owner: eng
canonical: true
last_verified: 2026-10-21
doc_type: runbook
scope: repo-wide
review_interval_days: 90
garden_lane: operator-runbooks
---

# Upstash MCP operator setup

Use this path only for an attended local forensic-report upload. Codex Cloud can
load the repository because `.codex/config.toml` intentionally has no Upstash
entry; Cloud secrets disappear before the agent phase and cannot safely start
this server. In Cloud, finish the draft and hand the upload to a local session
or the authenticated dashboard editor.

## Reviewed transport

The workspace pins `@upstash/mcp-server@0.4.1` and `esbuild@0.28.2` in
`package.json` and `pnpm-lock.yaml`. Normal repository setup installs those
reviewed artifacts. Config generation verifies the server entrypoint, bundles
its complete non-builtin dependency closure with an exact reviewed native
esbuild binary copied into a private temporary directory, and rejects any
output that differs from the reviewed runtime SHA-256. It syncs a private
temporary runtime file and atomically publishes it under
`~/.codex/mcp-runtimes/`, so an interrupted write cannot poison the stable
runtime path. The generator itself runs from the immutable Git object for a
human-reviewed commit, not from mutable working-tree source.

The personal config uses absolute paths for Node, the repository-owned
launcher, and that personal runtime. It also stores an inline verifier outside
the checkout. Before importing any checkout code, the verifier checks the
launcher against its reviewed SHA-256 and imports that exact byte snapshot from
memory. The launcher then verifies the personal runtime, passes those exact
bytes to a child over a private file descriptor, and imports the snapshot from
memory with `--disable-telemetry`. Runtime startup does not load workspace
`node_modules`. This chain cannot select code from the session's working
directory, install a missing package, or resolve a newer version from the
registry.

- npm integrity:
  `sha512-XivETU5Wu68p1xFNaePY3/sePtkBwVbCNJ9+tS3lvuRXguEdTIShkLO4T/Jut0Y20YM7koDBBimVDr2IKJtnrg==`
- npm shasum: `5d5dd5c7f0a4241b328d888fea2e2cd2b0ef2914`
- launcher SHA-256:
  `92a90c9c718a0d4da874cbf7e4b0cfd4d5ebe6220c1f8594ccfacbe6afddac3f`
- dependency-closed runtime SHA-256:
  `94d338088860b8e3b545564d2bb166198012aa31e192e36191468b1fb3b9ac20`
- entrypoint SHA-256:
  `562db550d8301834bc6c9aa22508ad11ae42805f1e3d583bc8df54c8091b70e1`
- upstream git commit: `81d7010f4d4a712492209204c80ffe0c72e0f244`

The reviewed dependency closure uses native Zod 4.6.6 schemas and
`@modelcontextprotocol/server@2.3.1`, `@modelcontextprotocol/node@2.1.1`,
`@hono/node-server@1.19.17`, and `hono@4.13.14`. This repair leaves the Hono
security floor (`GHSA-hxh3-vqpv-xpqv`) at `4.13.14` and esbuild at `0.28.2`.
Future dependency or bundler changes require the same artifact review, runtime
rebuild, hash update, and focused contract checks as a server-version update.
Do not reuse a runtime hash across different dependency closures.

The published entrypoint reads `UPSTASH_EMAIL` and `UPSTASH_API_KEY` when the
matching command flags are absent. The reviewed config omits those flags,
disables upstream telemetry, and exposes only
`redis_database_list_databases` and
`redis_database_run_redis_commands`. Updating the version requires reviewing
the new published artifact, recording its integrity and commit here, rebuilding
the dependency-closed runtime with the config renderer, updating both runtime
and launcher hashes, and updating the focused contract test.

Version 0.4.1 removes `redis_database_start_free` and marks local stdio as no
longer maintained. Its Box tools stay hidden without Box credentials. Keep the
existing Redis-only allowlist; do not inject `UPSTASH_BOX_API_KEY`, enable HTTP,
or migrate transport as part of this artifact update. Activation still needs a
human-reviewed commit, immutable archive generation, and attended discovery.

## Provision or rotate the key

[ADR 0060](../adr/0060-upstash-management-key-bootstrap.md) owns this bootstrap
exception. An authorized human must approve and perform each key creation and
revocation in [Upstash Console](https://console.upstash.com/account/api). Agents
must not click, call, or script those mutations.

For first setup:

1. Get explicit human approval to create a dedicated management key.
2. The human creates a key named `monitoring-forensic-upload-<owner>` in Upstash
   Console and stores the email and key in the approved external secret manager.
3. Keep the values out of shell history, repo files, Codex config, command
   arguments, support output, and chat. Do not use `codex mcp add` with
   credential flags.

For rotation:

1. Get explicit human approval, then have the human create a replacement key.
2. Update the external secret-manager record.
3. Start a fresh attended Codex session and verify database discovery.
4. After verification, get explicit approval and have the human revoke the old
   key. Retain the old key until step 3 succeeds.

The key is account-wide. A read-only key cannot run the Redis write used by the
CAS uploader, so tool allowlisting and the MCP approval prompt are required
controls rather than substitutes for provider-side least privilege.

## Configure local Codex

Choose the full commit SHA that a human reviewed on GitHub. Load the complete
local generator module closure from that immutable Git object, then point the
reviewed snapshot at the checkout that will own the transport:

```bash
REVIEWED_HEAD=PASTE_REVIEWED_FULL_COMMIT_SHA_HERE
REVIEWED_SNAPSHOT=$(mktemp -d)
git cat-file -e "$REVIEWED_HEAD^{commit}"
set -o pipefail
git archive --format=tar "$REVIEWED_HEAD" \
  scripts/mcp/render-upstash-mcp-config.mjs \
  scripts/mcp/build-upstash-mcp-runtime.mjs \
  scripts/mcp/upstash-mcp-launcher.mjs | tar -x -C "$REVIEWED_SNAPSHOT"
node "$REVIEWED_SNAPSHOT/scripts/mcp/render-upstash-mcp-config.mjs" \
  --repo-root "$PWD"
```

The command also creates the reviewed, credential-free runtime under
`~/.codex/mcp-runtimes/` with no group or other permissions. Copy its
credential-free config output into `~/.codex/config.toml`. The checked-in
[`.codex/upstash-mcp.example.toml`](../../.codex/upstash-mcp.example.toml) shows
the output shape but contains placeholder paths. Keep `enabled = false` as the
normal state. Regenerate the table after moving the checkout or Node binary, and
after any commit that moves or edits the launcher — the table embeds the
launcher's absolute path and its SHA-256, so a stale table refuses to start.
The launcher moved from `scripts/` to `scripts/mcp/` in the P6 scripts
reorganization, which changed both.
The reviewed renderer rejects direct execution from its owning `scripts/mcp/`
directory before loading the builder. The immutable Git object, not that
self-check, is the trust boundary against unreviewed working-tree changes. The
temporary snapshot contains source only and no credential. Let the system
temporary-directory cleanup remove it. After an intentional launcher, server,
dependency, or bundler edit, review the change, update the affected pinned
hashes, choose the new reviewed commit SHA, and regenerate the table. Generation
refuses a changed esbuild package manifest or native binary before execution,
and refuses a dependency closure that does not match the reviewed runtime hash.
Do not add an Upstash table to the repository's `.codex/config.toml`. The
absolute launcher remains bound to this checkout even when Codex starts from a
different working directory. Git pins the hashed launcher to LF bytes. If the
checkout changes the launcher or the personal runtime afterward, startup stops
before changed code can read the injected account key.

For an attended upload session, use the approved secret-manager integration to
inject `UPSTASH_EMAIL` and `UPSTASH_API_KEY` into the Codex process and enable
the server with the highest-precedence one-session override:

```bash
codex --config 'mcp_servers.upstash.enabled=true'
```

The command contains no credential. Do not replace it with literal `export`
examples or credential-bearing flags; both are easy to capture in history or
diagnostic output. Desktop and IDE sessions must receive the same two process
environment values from the external secret manager before startup, then use a
personal `enabled = true` only for the attended session.

## Validate without exposing values

Run the repository contract test first:

```bash
node --test scripts/mcp/upstash-mcp-config.test.mjs
```

The example stores only environment-variable names, so `codex mcp list` cannot
render the credential values for this server. Still treat the full command as
secret-adjacent because another personal server may use unsafe arguments. For a
shared log, record only these facts after redaction:

- server name is `upstash`;
- workspace package and lockfile resolve exactly `@upstash/mcp-server@0.4.1`;
- Node and the repository-owned launcher use absolute paths;
- the personal config verifies the reviewed launcher SHA-256 before importing
  checkout code;
- config generation verifies and bundles the reviewed entrypoint and its full
  non-builtin dependency closure;
- config generation runs only a reviewed native esbuild binary snapshot and
  atomically publishes the private runtime;
- the launcher verifies and executes the reviewed runtime byte snapshot without
  loading workspace `node_modules`;
- credential flags are absent;
- forwarded names are `UPSTASH_EMAIL` and `UPSTASH_API_KEY`;
- only the two reviewed tools are enabled;
- Redis command execution requires a prompt.

Never print the process environment to validate this setup. In the attended
session, call database discovery and confirm the exact `address-labels` result;
do not perform a write as a connectivity test.
