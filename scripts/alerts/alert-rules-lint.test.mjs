#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { load as loadYaml } from "js-yaml";
import picomatch from "picomatch";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GRAFANA_MESSAGE_TEMPLATE_CAP,
  MESSAGE_TEMPLATE_BUDGET,
  countMessageTemplates,
  extractExpressions,
  lintPromql,
  messageTemplateCapFailures,
  neutralize,
  pegPolicyVersionDigest,
  referencedMetricNames,
  registeredMetricNames,
  stripComments,
  unescapeHcl,
  validatePegPolicyBundle,
  validatePegPromqlExpressions,
} from "./alert-rules-lint.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const script = path.resolve(__dirname, "alert-rules-lint.mjs");
const pegPolicyFixture = JSON.parse(
  readFileSync(
    path.resolve(repoRoot, "alerts/rules/peg-thresholds.json"),
    "utf8",
  ),
);
const pegRegistryFixture = JSON.parse(
  readFileSync(
    path.resolve(repoRoot, "metrics-bridge/peg-registry.json"),
    "utf8",
  ),
);

let passed = 0;
let failed = 0;

function fail(name, message) {
  failed += 1;
  process.stderr.write(`FAIL ${name}\n  ${message}\n`);
}

function pass(name) {
  passed += 1;
  process.stdout.write(`PASS ${name}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function durationSeconds(raw) {
  const [, amount, unit] = raw.match(/^(\d+)([smh])$/) ?? [];
  assert(amount, `unsupported duration: ${raw}`);
  return Number(amount) * { s: 1, m: 60, h: 3600 }[unit];
}

function simulateRecoveryHold(samples, keepFiringFor, intervalSeconds = 60) {
  let state = "Alerting";
  let recoveringSince = null;
  const transitions = [];
  samples.forEach((isBreaching, index) => {
    const at = index * intervalSeconds;
    if (isBreaching) {
      if (state === "Recovering") transitions.push([at, "Alerting"]);
      state = "Alerting";
      recoveringSince = null;
      return;
    }
    if (state === "Alerting") {
      state = "Recovering";
      recoveringSince = at;
      transitions.push([at, "Recovering"]);
      return;
    }
    if (state === "Recovering" && at - recoveringSince >= keepFiringFor) {
      state = "Normal";
      transitions.push([at, "Normal"]);
    }
  });
  return transitions;
}

function resolvesAsMissingSeries(samples, evaluationsToResolve) {
  let consecutiveMissing = 0;
  return samples.some((isPresent) => {
    consecutiveMissing = isPresent ? 0 : consecutiveMissing + 1;
    return consecutiveMissing >= evaluationsToResolve;
  });
}

function extractBlockAt(source, startIndex) {
  const openBrace = source.indexOf("{", startIndex);
  assert(openBrace >= 0, "block opening brace not found");

  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") depth -= 1;
    if (depth === 0) return source.slice(startIndex, i + 1);
  }
  throw new Error("block closing brace not found");
}

function blocksFor(source, marker) {
  const blocks = [];
  let searchFrom = 0;
  while (true) {
    const markerIndex = source.indexOf(marker, searchFrom);
    if (markerIndex === -1) return blocks;
    blocks.push(extractBlockAt(source, markerIndex));
    searchFrom = markerIndex + marker.length;
  }
}

function test(name, fn) {
  try {
    fn();
    pass(name);
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error));
  }
}

function runCli(options = {}) {
  return spawnSync(process.execPath, [script], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
}

test("neutralize Terraform format verbs and interpolations", () => {
  assert(
    neutralize("floor(((%s) %% 86400) / 3600)") ===
      "floor(((placeholder_metric) % 86400) / 3600)",
    "expected %% to become a literal PromQL modulo operator",
  );
  assert(
    neutralize("${local.a} >= ${local.b}") ===
      "placeholder_metric >= placeholder_metric",
    "expected Terraform interpolations to become placeholder selectors",
  );
});

test("unescapeHcl removes escaped HCL quotes", () => {
  assert(
    unescapeHcl('sum(x{s=\\"error\\"})') === 'sum(x{s="error"})',
    "expected escaped quotes to be unescaped",
  );
});

test("extractExpressions covers supported HCL shapes", () => {
  const fixture = stripComments(`
locals {
  # expr = "comment_only_metric"
  ratio_promql = "up == 1"
  inline_comment_expr = "up == 1" # valid HCL inline comment
  slash_comment_expr = "sum(rate(http_requests_total{url=\\"https://example.test\\"}[5m]))" // valid HCL inline comment
  foo_regex = format("^%s$", local.foo)
  age_expr = format(
    "floor(((%s) %% 86400) / 3600)",
    local.source,
  )
  outlier_expr = <<-EOT
sum(up)
EOT
}

resource "grafana_rule_group" "fixture" {
  rule {
    data {
      model = jsonencode({
        expr = "mento_pool_limit_pressure"
      })
    }
    data {
      model = jsonencode({
        expr = join(" and ", [
          "up == 1",
          "mento_cdp_shutdown",
        ])
      })
    }
    data {
      model = jsonencode({
        expr = format(
          "%s unless (%s)",
          join(" and ", [
            "last_over_time(mento_pool_rebalance_effectiveness[1h])",
            "mento_pool_limit_pressure",
          ]),
          local.window,
        )
      })
    }
  }
}
`);
  const expressions = extractExpressions("fixture.tf", fixture);
  assert(
    expressions.length === 13,
    `expected 13 expressions, got ${expressions.length}: ${JSON.stringify(expressions)}`,
  );
  assert(
    expressions.some((entry) => entry.expr === "up == 1"),
    "expected single-line expression with inline HCL comment",
  );
  assert(
    expressions.some((entry) =>
      entry.expr.includes('url="https://example.test"'),
    ),
    "expected // inside a quoted string to be preserved",
  );
  assert(
    expressions.some(
      (entry) =>
        entry.kind === "format" &&
        entry.expr === "floor(((%s) %% 86400) / 3600)",
    ),
    "expected multiline format() expression",
  );
  assert(
    !expressions.some((entry) => entry.expr.includes("^%s$")),
    "foo_regex format local should not be extracted",
  );
  assert(
    !expressions.some((entry) => entry.expr === "comment_only_metric"),
    "full-line comments should not be extracted",
  );
  assert(
    expressions.some(
      (entry) =>
        entry.kind === "join-elem" &&
        entry.expr === "last_over_time(mento_pool_rebalance_effectiveness[1h])",
    ),
    "expected format-wrapped join fragment with a range selector",
  );
  assert(
    expressions.some(
      (entry) =>
        entry.kind === "join" &&
        entry.expr ===
          "last_over_time(mento_pool_rebalance_effectiveness[1h]) and mento_pool_limit_pressure",
    ),
    "expected full joined PromQL expression",
  );
});

test("extractExpressions binds reserved peg locals to rollover scope", () => {
  const fixture = stripComments(`
locals {
  peg_active_deviation_promql = "mento_peg_deviation_bps{policy_version=\\"\${local.peg_active_policy_version}\\"} > 25"
  peg_previous_deviation_expr = <<-EOT
mento_peg_deviation_bps{policy_version="\${local.peg_previous_policy_version}"} > 25
EOT
  peg_rollover_ack_health_expr = format(
    "absent(mento_peg_policy_version{policy_version=\\"\${local.peg_active_policy_version}\\"})",
  )
  peg_active_health_promql = join(" and ", [
    "mento_peg_blind{policy_version=\\"\${local.peg_active_policy_version}\\"} == 0",
    "mento_peg_source_healthy{policy_version=\\"\${local.peg_active_policy_version}\\"} == 1",
  ])
}
`);
  const expressions = extractExpressions("rules-peg.tf", fixture).filter(
    ({ expr }) => expr.includes("mento_peg_"),
  );

  assert(
    expressions.length === 6,
    `expected six scoped peg expressions, got ${JSON.stringify(expressions)}`,
  );
  assert(
    expressions.some(
      ({ pegRule }) =>
        pegRule?.kind === "decision" && pegRule.policy === "active",
    ),
    "expected an active decision scope",
  );
  assert(
    expressions.some(
      ({ pegRule }) =>
        pegRule?.kind === "decision" && pegRule.policy === "previous",
    ),
    "expected a previous decision scope",
  );
  assert(
    expressions.some(({ pegRule }) => pegRule?.kind === "rollover-ack"),
    "expected a rollover-ack scope",
  );
  const failures = validatePegPromqlExpressions(expressions, {
    active: "europ-v2",
    previous: "europ-v1",
  });
  assert(
    failures.length === 0,
    `expected extracted rollover scopes to validate: ${failures.join("\n")}`,
  );
});

test("extractExpressions parses scoped map-comprehension format templates", () => {
  const fixture = stripComments(`
locals {
  peg_active_deviation_promql = {
    for source_id, source in local.sources : source_id => format(
      "mento_peg_deviation_bps > %g",
      source.threshold,
    )
  }
}
`);
  const [expression] = extractExpressions("rules-peg.tf", fixture);
  assert(expression !== undefined, "expected map format expression");
  assert(
    expression.kind === "map-format" &&
      expression.pegRule?.kind === "decision" &&
      expression.pegRule.policy === "active",
    `expected active map scope, got ${JSON.stringify(expression)}`,
  );
  assert(
    lintPromql(neutralize(expression.expr)) === null,
    `expected extracted map expression to parse: ${expression.expr}`,
  );
});

test("extractExpressions parses rendered join() syntax", () => {
  const fixture = stripComments(`
data {
  model = jsonencode({
    expr = join(" ;; ", [
      "up == 1",
      "up == 0",
    ])
  })
}
`);
  const joined = extractExpressions("bad-join.tf", fixture).find(
    (entry) => entry.kind === "join",
  );
  assert(joined !== undefined, "expected joined PromQL expression");
  assert(
    lintPromql(neutralize(joined.expr)) !== null,
    `expected invalid join separator to fail parsing, got: ${joined.expr}`,
  );
});

test("lintPromql returns null for valid expressions and a message for invalid ones", () => {
  assert(lintPromql("up == 1") === null, "expected valid PromQL to pass");
  assert(
    lintPromql("sum(rate(mento_pool_oracle_ok[5m])") !== null,
    "expected unbalanced PromQL to fail",
  );
});

test("metric name helpers extract registered and referenced names", () => {
  const registered = registeredMetricNames(`
    { name: "mento_pool_oracle_ok" },
    { name: "mento_cdp_shutdown" },
    { name: "mento_peg_deviation_bps" },
    { name: "not_a_mento_metric" },
  `);
  assert(
    JSON.stringify(registered) ===
      JSON.stringify([
        "mento_pool_oracle_ok",
        "mento_cdp_shutdown",
        "mento_peg_deviation_bps",
      ]),
    `unexpected registered names: ${JSON.stringify(registered)}`,
  );

  const referenced = referencedMetricNames(`
    expr = "mento_pool_oracle_ok + mento_cdp_shutdown + mento_peg_deviation_bps + mento_other_ignored"
  `);
  assert(
    JSON.stringify(referenced) ===
      JSON.stringify([
        "mento_pool_oracle_ok",
        "mento_cdp_shutdown",
        "mento_peg_deviation_bps",
      ]),
    `unexpected referenced names: ${JSON.stringify(referenced)}`,
  );
});

function freshPegPolicy() {
  return structuredClone(pegPolicyFixture);
}

function sealPolicyVersion(policyVersion, prefix) {
  policyVersion.version = `${prefix}-${pegPolicyVersionDigest(policyVersion)}`;
}

function pegPolicyFailures(policy) {
  return validatePegPolicyBundle(policy, pegRegistryFixture).join("\n");
}

test("committed peg policy is strict and matches the registry", () => {
  const failures = validatePegPolicyBundle(
    pegPolicyFixture,
    pegRegistryFixture,
  );
  assert(
    failures.length === 0,
    `expected committed policy to pass:\n${failures.join("\n")}`,
  );
});

test("peg policy requires distinct complete active and previous versions", () => {
  const validRollover = freshPegPolicy();
  validRollover.previous = structuredClone(validRollover.active);
  sealPolicyVersion(validRollover.previous, "europ-v0");
  assert(
    validatePegPolicyBundle(validRollover, pegRegistryFixture).length === 0,
    "expected a complete distinct previous policy to pass",
  );

  const duplicate = structuredClone(validRollover);
  duplicate.previous.version = duplicate.active.version;
  assert(
    /must differ from active\.version/.test(pegPolicyFailures(duplicate)),
    "expected duplicate rollover versions to fail",
  );

  const incomplete = structuredClone(validRollover);
  delete incomplete.previous.assets;
  assert(
    /peg policy\.previous: missing assets/.test(pegPolicyFailures(incomplete)),
    "expected incomplete previous policy to fail",
  );
});

test("peg policy rejects unknown fields and source-id drift", () => {
  const policy = freshPegPolicy();
  const asset = policy.active.assets["europ-schuman"];
  asset.unreviewedThreshold = 1;
  delete asset.sources.kraken_usd;
  asset.sources.kraken_typo = structuredClone(asset.sources.kraken_eur);

  const failures = pegPolicyFailures(policy);
  assert(
    /unknown field unreviewedThreshold/.test(failures),
    "expected strict asset fields",
  );
  assert(/missing kraken_usd/.test(failures), "expected missing source id");
  assert(
    /unknown field kraken_typo/.test(failures),
    "expected extra source id",
  );
});

test("peg policy requires exactly one registry-aligned deep venue", () => {
  const policy = freshPegPolicy();
  const asset = policy.active.assets["europ-schuman"];
  asset.sources.kraken_eur.authority = "deep";
  asset.deepVenueSource = "kraken_eur";

  const failures = pegPolicyFailures(policy);
  assert(
    /expected exactly one deep venue/.test(failures),
    "expected multiple deep sources to fail",
  );
  assert(
    /expected secondary for registry role secondary/.test(failures),
    "expected source authority to match registry role",
  );
});

test("peg policy requires bounded listing confirmation and matching staleness", () => {
  const policy = freshPegPolicy();
  const source = policy.active.assets["europ-schuman"].sources.bitvavo_eur;
  source.pollIntervalSeconds = 30;
  source.staleAfterSeconds = 59;
  source.listingAbsentConsecutiveChecks = 2;
  source.referenceSizeCap = 0;

  const failures = pegPolicyFailures(policy);
  assert(
    /referenceSizeCap: must be > 0/.test(failures),
    "expected positive reference-size cap",
  );
  assert(
    /staleAfterSeconds: must cover pollIntervalSeconds \* listingAbsentConsecutiveChecks/.test(
      failures,
    ),
    "expected staleness to cover listing confirmation",
  );
  source.staleAfterSeconds = 60;
  source.listingAbsentConsecutiveChecks = 1_001;
  const boundedFailures = pegPolicyFailures(policy);
  assert(
    /listingAbsentConsecutiveChecks: must be <= 1000/.test(boundedFailures),
    "expected bounded listing confirmation",
  );
});

test("peg policy requires every source to declare listing confirmation", () => {
  const policy = freshPegPolicy();
  assert(
    policy.previous === null,
    "expected the committed policy predecessor to be cleared",
  );
  assert(
    pegPolicyFailures(policy) === "",
    "expected the checked-in active policy to declare every threshold",
  );

  delete policy.active.assets["europ-schuman"].sources.bitvavo_eur
    .listingAbsentConsecutiveChecks;
  assert(
    /listingAbsentConsecutiveChecks/.test(pegPolicyFailures(policy)),
    "expected every policy source to require an explicit threshold",
  );
});

test("peg policy enforces warning, critical, and sustain ordering", () => {
  const policy = freshPegPolicy();
  const asset = policy.active.assets["europ-schuman"];
  asset.criticalDeviationBps = asset.warnDeviationBps;
  asset.criticalSustainSeconds = asset.warnSustainSeconds - 1;

  const failures = pegPolicyFailures(policy);
  assert(
    /criticalDeviationBps: must be greater than warnDeviationBps/.test(
      failures,
    ),
    "expected deviation ordering failure",
  );
  assert(
    /criticalSustainSeconds: must be >= warnSustainSeconds/.test(failures),
    "expected sustain ordering failure",
  );
});

test("peg policy bounds freshness, blindness, coverage, and structural thresholds", () => {
  const policy = freshPegPolicy();
  const asset = policy.active.assets["europ-schuman"];
  asset.freshnessGraceSeconds = 0;
  asset.blindConsecutivePolls = 1_001;
  asset.durationQuantile = 1;
  asset.minimumCoverageFraction = 1.1;
  asset.structuralWarnFraction = 0;
  asset.permanentlyDeadSeconds = 0;

  const failures = pegPolicyFailures(policy);
  for (const field of [
    "freshnessGraceSeconds",
    "blindConsecutivePolls",
    "durationQuantile",
    "minimumCoverageFraction",
    "structuralWarnFraction",
    "permanentlyDeadSeconds",
  ]) {
    assert(failures.includes(field), `expected ${field} to fail validation`);
  }
});

test("peg policy version syntax matches the runtime contract", () => {
  const policy = freshPegPolicy();
  policy.active.version = "EUROP-v1";

  assert(
    /active\.version: expected a non-empty identifier/.test(
      pegPolicyFailures(policy),
    ),
    "expected uppercase runtime-incompatible policy version to fail",
  );
});

test("peg policy version suffix binds the immutable policy content", () => {
  const missingSuffix = freshPegPolicy();
  missingSuffix.active.version = "europ-v1";
  assert(
    /must end with the first 32 lowercase hex/.test(
      pegPolicyFailures(missingSuffix),
    ),
    "expected an unhashed policy version to fail",
  );

  const mutated = freshPegPolicy();
  mutated.active.assets["europ-schuman"].warnDeviationBps += 1;
  assert(
    /digest suffix .* does not match policy content/.test(
      pegPolicyFailures(mutated),
    ),
    "expected a content mutation with a retained suffix to fail",
  );

  sealPolicyVersion(mutated.active, "europ-v2");
  assert(
    validatePegPolicyBundle(mutated, pegRegistryFixture).length === 0,
    "expected resealing the changed policy content to pass",
  );
});

test("peg policy digest uses locale-independent code-point key order", () => {
  assert(
    pegPolicyVersionDigest({
      version: "ignored",
      assets: {
        "asset-a": {
          sources: {
            kraken_eur: { weight: 1 },
            kraken2_eur: { weight: 2 },
          },
        },
      },
      rolloverAckExpectedSeconds: 300,
    }) === "366f968f8c1281f3aa1a31126dfceff7",
    "expected CI digest to use code-point ordering for digit/underscore keys",
  );
});

test("peg policy accepts complete A-to-B topology while retaining previous", () => {
  const policy = freshPegPolicy();
  const registry = structuredClone(pegRegistryFixture);
  policy.previous = structuredClone(policy.active);
  sealPolicyVersion(policy.previous, "europ-v1");

  const newRegistrySource = structuredClone(
    registry["europ-schuman"].sources.find(
      (source) => source.id === "kraken_eur",
    ),
  );
  newRegistrySource.id = "kraken_eur_backup";
  registry["europ-schuman"].sources.push(newRegistrySource);
  policy.active.assets["europ-schuman"].sources.kraken_eur_backup =
    structuredClone(policy.active.assets["europ-schuman"].sources.kraken_eur);
  sealPolicyVersion(policy.active, "europ-v2");

  const failures = validatePegPolicyBundle(policy, registry);
  assert(
    failures.length === 0,
    `expected current B topology and retained A policy to pass:\n${failures.join("\n")}`,
  );

  delete policy.active.assets["europ-schuman"].sources.kraken_eur_backup;
  sealPolicyVersion(policy.active, "europ-v3");
  assert(
    /active.*missing kraken_eur_backup/.test(
      validatePegPolicyBundle(policy, registry).join("\n"),
    ),
    "expected current active policy drift from registry B to remain fatal",
  );
});

test("peg PromQL requires every metric selector to bind policy_version", () => {
  const failures = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{asset="europ-schuman",policy_version="europ-v1"} > 25 and mento_peg_observation_at{asset="europ-schuman"}',
      },
    ],
    { active: "europ-v1", previous: null },
  ).join("\n");

  assert(
    /mento_peg_observation_at is missing a policy_version matcher/.test(
      failures,
    ),
    `expected unbound freshness selector to fail: ${failures}`,
  );
});

test("peg PromQL keeps no-rollover selectors exact-active", () => {
  const versions = { active: "europ-v2", previous: null };
  const exact = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version="europ-v2"} > 25',
      },
    ],
    versions,
  );
  assert(
    exact.length === 0,
    `expected exact active selector to pass without rollover: ${exact.join("\n")}`,
  );

  const contaminated = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version=~"^(?:europ-v2|europ-v1)$"} > 25',
      },
    ],
    versions,
  );
  assert(
    contaminated.some((failure) => failure.includes("must equal active")),
    "expected a no-rollover union selector to fail",
  );
});

test("peg PromQL requires rule scope during rollover", () => {
  const failures = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version="europ-v2"} > 25',
      },
    ],
    { active: "europ-v2", previous: "europ-v1" },
  );
  assert(
    failures.some((failure) => failure.includes("must declare pegRule")),
    `expected unscoped rollover decision to fail: ${failures.join("\n")}`,
  );
});

test("peg PromQL decision rules bind their exact policy version", () => {
  const expression = (policy, matcher) => [
    {
      file: "rules-peg.tf",
      kind: "single",
      expr: `mento_peg_deviation_bps{policy_version${matcher}} > 25`,
      pegRule: { kind: "decision", policy },
    },
  ];
  const versions = { active: "europ-v2", previous: "europ-v1" };

  for (const [policy, matcher] of [
    ["active", '="europ-v1"'],
    ["active", '=~"^(?:europ-v2|europ-v1)$"'],
    ["previous", '="europ-v2"'],
    ["previous", '=~"^(?:europ-v2|europ-v1)$"'],
  ]) {
    const failures = validatePegPromqlExpressions(
      expression(policy, matcher),
      versions,
    );
    assert(
      failures.some((failure) =>
        failure.includes(`must equal ${policy} version`),
      ),
      `expected ${policy} ${matcher} to reject cross-version or union contamination`,
    );
  }

  const exact = [
    ...expression("active", '="europ-v2"'),
    ...expression("previous", '="europ-v1"'),
  ];
  const failures = validatePegPromqlExpressions(exact, versions);
  assert(
    failures.length === 0,
    `expected exact active and previous decisions to pass: ${failures.join("\n")}`,
  );
});

test("peg PromQL rejects unrelated interpolation and negative narrowing", () => {
  const expressions = (expr) => [
    {
      file: "rules-peg.tf",
      kind: "single",
      expr,
      pegRule: { kind: "decision", policy: "active" },
    },
  ];
  const versions = { active: "europ-v2", previous: "europ-v1" };

  const unrelated = validatePegPromqlExpressions(
    expressions(
      'mento_peg_deviation_bps{policy_version=~"${local.unrelated_regex}"} > 25',
    ),
    versions,
  );
  assert(
    unrelated.some((failure) => failure.includes("must equal active")),
    `expected unrelated interpolation to fail: ${unrelated.join("\n")}`,
  );

  const narrowed = validatePegPromqlExpressions(
    expressions(
      'mento_peg_deviation_bps{policy_version=~"^(?:europ-v2|europ-v1)$",policy_version!="europ-v2"} > 25',
    ),
    versions,
  );
  assert(
    narrowed.some((failure) => failure.includes("exactly one positive")),
    `expected negative narrowing to fail: ${narrowed.join("\n")}`,
  );
});

test("peg PromQL accepts only the approved policy-derived interpolation", () => {
  const failures = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version="${local.peg_active_policy_version}"} > 25',
        pegRule: { kind: "decision", policy: "active" },
      },
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version="${local.peg_previous_policy_version}"} > 25',
        pegRule: { kind: "decision", policy: "previous" },
      },
    ],
    { active: "europ-v2", previous: "europ-v1" },
  );
  assert(
    failures.length === 0,
    `expected approved policy interpolation to pass: ${failures.join("\n")}`,
  );

  const swapped = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'mento_peg_deviation_bps{policy_version="${local.peg_previous_policy_version}"} > 25',
        pegRule: { kind: "decision", policy: "active" },
      },
    ],
    { active: "europ-v2", previous: "europ-v1" },
  );
  assert(
    swapped.some((failure) => failure.includes("must equal active")),
    "expected a policy-slot interpolation used by the wrong rule to fail",
  );
});

test("peg PromQL requires exact dormant previous selectors before rollover", () => {
  const dormantPrevious = (expr) => [
    {
      file: "rules-peg.tf",
      kind: "format",
      expr,
      pegRule: { kind: "decision", policy: "previous" },
    },
  ];
  const versions = { active: "europ-v2", previous: null };
  const failures = validatePegPromqlExpressions(
    dormantPrevious(
      'mento_peg_deviation_bps{policy_version="${local.peg_previous_policy_version}"} > 25',
    ),
    versions,
  );
  assert(
    failures.length === 0,
    `expected dormant previous template to pass: ${failures.join("\n")}`,
  );

  for (const [name, expr, expectedFailure] of [
    [
      "missing selector",
      "mento_peg_deviation_bps > 25",
      "missing a policy_version selector",
    ],
    [
      "missing matcher",
      'mento_peg_deviation_bps{asset="europ"} > 25',
      "missing a policy_version matcher",
    ],
    [
      "negative matcher",
      'mento_peg_deviation_bps{policy_version!="${local.peg_previous_policy_version}"} > 25',
      "negative matcher",
    ],
    [
      "wildcard matcher",
      'mento_peg_deviation_bps{policy_version=~".*"} > 25',
      "must equal previous policy local",
    ],
    [
      "regex local matcher",
      'mento_peg_deviation_bps{policy_version=~"${local.peg_previous_policy_version}"} > 25',
      "must equal previous policy local",
    ],
    [
      "literal matcher",
      'mento_peg_deviation_bps{policy_version="europ-v1"} > 25',
      "must equal previous policy local",
    ],
  ]) {
    const rejected = validatePegPromqlExpressions(
      dormantPrevious(expr),
      versions,
    );
    assert(
      rejected.some((failure) => failure.includes(expectedFailure)),
      `expected dormant previous ${name} to fail: ${rejected.join("\n")}`,
    );
  }
});

test("committed peg rules preserve coverage, rollover, and routing invariants", () => {
  const ruleDefinitions = readFileSync(
    path.resolve(repoRoot, "alerts/rules/peg-rule-definitions.tf"),
    "utf8",
  );
  const source = [
    "peg-policy-locals.tf",
    "peg-promql-active.tf",
    "peg-promql-previous.tf",
    "peg-rule-definitions.tf",
    "rules-peg.tf",
  ]
    .map((file) =>
      readFileSync(path.resolve(repoRoot, "alerts/rules", file), "utf8"),
    )
    .join("\n");
  const contacts = readFileSync(
    path.resolve(repoRoot, "alerts/rules/peg-contact-points.tf"),
    "utf8",
  );
  const pegCriticalContact = contacts.slice(
    contacts.indexOf('resource "grafana_contact_point" "peg_critical"'),
    contacts.indexOf('resource "grafana_contact_point" "peg_page"'),
  );
  const templates = readFileSync(
    path.resolve(repoRoot, "alerts/rules/peg-message-templates.tf"),
    "utf8",
  );
  const europPolicies = [pegPolicyFixture.active.assets["europ-schuman"]];

  assert(
    source.includes("increase(mento_peg_poll_success_total") &&
      source.includes("increase(mento_peg_usable_decision_total") &&
      source.includes("ceil(item.asset.warnSustainSeconds") &&
      source.includes("ceil(item.asset.criticalSustainSeconds") &&
      !source.includes("count_over_time(mento_peg_deviation_bps") &&
      !source.includes("count_over_time(mento_peg_source_healthy"),
    "duration rules must require both counters at a whole-decision coverage floor",
  );
  assert(
    source.includes("== bool 0 or absent(mento_peg_source_healthy") &&
      source.includes(
        "item.asset.criticalDeviationBps + item.source.conversionErrorBps",
      ) &&
      source.includes(
        "item.asset.premiumWarnBps + item.source.conversionErrorBps",
      ),
    "health comparisons and conversion error bands must stay explicit",
  );
  for (const policy of ["active", "previous"]) {
    assert(
      source.includes(`peg_${policy}_authoritative_sources = {`) &&
        source.includes(
          `peg_${policy}_operational_sources = local.peg_${policy}_authoritative_sources`,
        ) &&
        source.includes(`peg_${policy}_secondary_sources = {`) &&
        source.includes(`peg_${policy}_source_unhealthy_for_duration = {`) &&
        source.includes(
          'peg_secondary_source_unhealthy_for_duration = "1800s"',
        ) &&
        source.includes('item.source.authority != "display"') &&
        source.includes(
          'item.source.authority == "secondary" ? local.peg_secondary_source_unhealthy_for_duration',
        ) &&
        ruleDefinitions.includes(
          `for key, item in local.peg_${policy}_operational_sources : "${policy}-unhealthy-\${key}" => {`,
        ) &&
        ruleDefinitions.includes(
          `for key, item in local.peg_${policy}_secondary_sources : "${policy}-dead-\${key}" => {`,
        ) &&
        ruleDefinitions.includes(
          `for_duration       = local.peg_${policy}_source_unhealthy_for_duration[key]`,
        ) &&
        !ruleDefinitions.includes(
          `for key, item in local.peg_${policy}_sources : "${policy}-unhealthy-\${key}" => {`,
        ) &&
        !ruleDefinitions.includes(
          `for key, item in local.peg_${policy}_non_deep_sources : "${policy}-dead-\${key}" => {`,
        ),
      `${policy} source-health rules must skip display sources, hold secondary failures for 30 minutes, and retain deep two-poll duration`,
    );
  }
  for (const policy of ["active", "previous"]) {
    const policyVersion = `\${local.peg_${policy}_policy_version}`;
    const sourceUnhealthy =
      `(mento_peg_source_healthy{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${policyVersion}\\"} == bool 0 ` +
      `or absent(mento_peg_source_healthy{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${policyVersion}\\"})) ` +
      `and on(asset,policy_version) (time() - mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${policyVersion}\\"} <= %d)`;
    assert(
      source.includes(sourceUnhealthy),
      `${policy} source health must fail closed for an absent exact source while the exact asset heartbeat is fresh`,
    );

    const failures = validatePegPromqlExpressions(
      [
        {
          file: `peg-promql-${policy}.tf`,
          kind: "format",
          expr: sourceUnhealthy.replaceAll('\\"', '"'),
          pegRule: { kind: "decision", policy },
        },
      ],
      { active: "europ-v2", previous: "europ-v1" },
    );
    assert(
      failures.length === 0,
      `${policy} absent source-health fallback must retain exact policy scoping: ${failures.join("\\n")}`,
    );
  }
  assert(
    source.includes(
      'mento_peg_blind_consecutive_polls{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} >= bool %d and on(asset,policy_version) (time() - mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} <= %d)',
    ) &&
      source.includes(
        'mento_peg_blind_consecutive_polls{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} >= %d and on(asset,policy_version) (time() - mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} <= %d)',
      ) &&
      source.includes("asset.blindConsecutivePolls") &&
      !source.includes(
        "blindConsecutivePolls * asset.sources[asset.deepVenueSource].pollIntervalSeconds",
      ) &&
      source.includes(
        'max_over_time(mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"}[%ds]) > bool %d',
      ) &&
      source.includes(
        'max_over_time(mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"}[%ds]) > bool %d',
      ),
    "active blindness must retain a healthy false series with bool while missing or stale inputs remain NoData, and previous policy semantics stay unchanged",
  );
  assert(
    source.includes(
      'mento_peg_blind_consecutive_polls{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} >= %d and on(asset,policy_version) (time() - mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} <= %d) and on(asset,policy_version) ((mento_peg_structural_saturation{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} >= %g and on(asset,policy_version) mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} == 1) or (mento_peg_spread_bps',
    ) &&
      source.includes(
        'mento_peg_blind_consecutive_polls{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} >= %d and on(asset,policy_version) (time() - mento_peg_last_poll{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} <= %d) and on(asset,policy_version) ((mento_peg_structural_saturation{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} >= %g and on(asset,policy_version) mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} == 1) or (mento_peg_spread_bps',
      ) &&
      !source.includes("mento_peg_blind{"),
    "blind-while-stressed must gate only structural saturation on pool reachability so market stress remains independently page-capable",
  );
  assert(
    source.includes("mento_peg_filled_fraction") &&
      (source.match(/\} \* 100 or on\(\) vector\(-1\)/g) ?? []).length === 4 &&
      !source.includes("(mul $values.Fill.Value") &&
      !source.includes("(mul $values.Structural.Value"),
    "annotation percentages must be scaled in PromQL because Grafana annotation templates do not expose Sprig math",
  );
  assert(
    source.includes(
      'name               = "Peg Blind Warning [${asset_id} · active]"',
    ) &&
      /active-blind-\$\{asset_id\}[\s\S]{0,400}no_data_state\s+=\s+"Alerting"/.test(
        source,
      ) &&
      /active-blind-stressed-\$\{asset_id\}[\s\S]{0,400}no_data_state\s+=\s+"OK"/.test(
        source,
      ) &&
      /previous-blind-\$\{asset_id\}[\s\S]{0,400}no_data_state\s+=\s+"OK"/.test(
        source,
      ),
    "only active blind producer absence should fail closed through NoData",
  );
  assert(
    source.includes(
      "peg_rollover_rule_definitions = local.peg_previous_policy == null ? {} : {",
    ),
    "rollover-stuck rule must exist only while a previous policy is retained",
  );
  assert(
    !/peg_previous_[a-z0-9_]+_(?:promql|expr)[\s\S]{0,300}unless\s+mento_peg_policy_version/.test(
      source,
    ),
    "previous decisions must not stop at the first active-policy ACK",
  );
  assert(
    source.includes("for_each = local.peg_rule_definitions") &&
      source.includes('name             = "Peg Monitoring"') &&
      source.includes("notification_settings {") &&
      source.includes("grafana_contact_point.peg_market_warning") &&
      source.includes("grafana_contact_point.peg_ops_warning") &&
      source.includes("grafana_contact_point.peg_critical") &&
      !/notification\s*=\s*local\.peg_notify_page/.test(source) &&
      contacts.includes("peg_contact_point_names = {") &&
      contacts.includes("name = local.peg_contact_point_names.critical") &&
      contacts.includes('critical = "Peg critical alerts (#alerts-peg)"') &&
      contacts.includes(
        "contact_point   = local.peg_contact_point_names.critical",
      ) &&
      !pegCriticalContact.includes("victorops {") &&
      !pegCriticalContact.includes("var.slack_channel_critical") &&
      pegCriticalContact.includes("var.slack_channel_peg") &&
      contacts.includes(
        '["alertname", "grafana_folder", "asset", "source", "policy_version"]',
      ) &&
      templates.includes('{{ define "peg.slack.title"') &&
      templates.includes('{{ define "peg.slack.message"') &&
      !pegCriticalContact.includes("peg_victorops") &&
      templates.includes("range .Alerts.Firing") &&
      templates.includes("range .Alerts.Resolved") &&
      templates.includes("*Executable price:*") &&
      templates.includes("*Downside deviation:*") &&
      templates.includes("*Executable fill:*") &&
      templates.includes("*Spread:*") &&
      templates.includes("*Structural saturation:*") &&
      source.includes('ref_id         = "Spread"') &&
      source.includes(
        "try(coalesce(rule.value.spread_expr, local.peg_empty_context_promql), local.peg_empty_context_promql)",
      ) &&
      pegCriticalContact.includes("grafana_message_template.peg_slack_message"),
    "peg rules must route a complete decision package with a safe spread fallback for absent or null expressions",
  );
  assert(
    !source.includes("mute_timing") && !contacts.includes("mute_timing"),
    "peg decisions must not inherit the FX weekend mute",
  );
  assert(
    source.includes(
      'mento_peg_listing_state{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\",state=\\"absent\\"} == 1',
    ) &&
      source.includes(
        'mento_peg_listing_absent_consecutive_checks{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} >= %d',
      ) &&
      source.includes(
        'mento_peg_listing_state{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\",state=\\"absent\\"} == 1',
      ) &&
      source.includes(
        'mento_peg_listing_absent_consecutive_checks{asset=\\"%s\\",source=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} >= %d',
      ) &&
      source.includes("time() - mento_peg_listing_checked_at") &&
      !source.includes("changes(mento_peg_listing") &&
      !source.includes("min_over_time(mento_peg_listing") &&
      !source.includes("count_over_time(mento_peg_listing"),
    "listing alerts must use instant exact-version producer state, bounded streak, and fresh authoritative check time",
  );
  assert(
    !source.includes(
      "peg_legacy_listing_absent_consecutive_checks_policy_version",
    ) &&
      !source.includes("source.listingAbsentConsecutiveChecks,") &&
      source.includes(
        "listing_absent_consecutive_checks = source.listingAbsentConsecutiveChecks",
      ),
    "listing confirmation must come directly from each active or retained policy source",
  );
  assert(
    source.includes(
      'for key, item in local.peg_active_non_deep_sources : "active-registry-rot-${key}"',
    ) &&
      source.includes(
        'for key, item in local.peg_previous_non_deep_sources : "previous-registry-rot-${key}"',
      ) &&
      source.includes(
        'for key, item in local.peg_active_deep_sources : "active-critical-path-unreachable-${key}"',
      ) &&
      source.includes(
        'for key, item in local.peg_previous_deep_sources : "previous-critical-path-unreachable-${key}"',
      ) &&
      europPolicies.every(
        (asset) =>
          asset.deepVenueSource === "bitvavo_eur" &&
          asset.sources.bitvavo_eur.authority === "deep" &&
          asset.sources.kraken_eur.authority === "secondary" &&
          asset.sources.kraken_usd.authority === "display",
      ),
    "registry rot must cover all non-deep sources including display while critical-path loss stays deep-only",
  );
  for (const rulePrefix of [
    "active-registry-rot",
    "previous-registry-rot",
    "active-critical-path-unreachable",
    "previous-critical-path-unreachable",
    "active-indexed-pool-unreachable",
    "previous-indexed-pool-unreachable",
  ]) {
    const ruleStart = ruleDefinitions.indexOf(rulePrefix);
    assert(ruleStart >= 0, `expected ${rulePrefix} definition`);
    const mapStart = ruleDefinitions.lastIndexOf("\n    {", ruleStart);
    assert(mapStart >= 0, `expected ${rulePrefix} map block`);
    const ruleBlock = extractBlockAt(ruleDefinitions, mapStart);
    assert(
      /for_duration\s+=\s+"0s"/.test(ruleBlock) &&
        /no_data_state\s+=\s+"OK"/.test(ruleBlock) &&
        /severity\s+=\s+"warning"/.test(ruleBlock) &&
        /route\s+=\s+"ops"/.test(ruleBlock) &&
        /notification\s+=\s+local\.peg_notify_ops_warning/.test(ruleBlock) &&
        !ruleBlock.includes("local.peg_notify_page"),
      `${rulePrefix} must be an immediate no-data-safe ops warning and never page`,
    );
  }
  assert(
    source.includes(
      '(mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"} == bool 0 or absent(mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_active_policy_version}\\"})) and on(asset,policy_version) (time() - mento_peg_last_poll',
    ) &&
      source.includes(
        '(mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"} == bool 0 or absent(mento_peg_indexed_pool_reachable{asset=\\"%s\\",policy_version=\\"${local.peg_previous_policy_version}\\"})) and on(asset,policy_version) (time() - mento_peg_last_poll',
      ),
    "indexed-pool reachability must fail closed only while the exact-version asset heartbeat is fresh",
  );
  assert(
    source.includes('ref_id         = "ListingAge"') &&
      source.includes(
        "try(coalesce(rule.value.listing_age_expr, local.peg_empty_context_promql), local.peg_empty_context_promql)",
      ) &&
      templates.includes("*Listing state:*") &&
      templates.includes("*Listing checked:*"),
    "listing messages must include state and age with an evaluable sentinel fallback",
  );
});

test("Peg alerts never page or mention @support-engineer", () => {
  const rulesDir = path.resolve(repoRoot, "alerts/rules");
  const templates = readFileSync(
    path.join(rulesDir, "peg-message-templates.tf"),
    "utf8",
  );
  const contacts = readFileSync(
    path.join(rulesDir, "peg-contact-points.tf"),
    "utf8",
  );

  const definitions = readFileSync(
    path.join(rulesDir, "peg-rule-definitions.tf"),
    "utf8",
  );
  const routedContacts = contacts.slice(
    0,
    contacts.indexOf('resource "grafana_contact_point" "peg_page"'),
  );
  const routingLocals = contacts.slice(contacts.indexOf("locals {"));

  assert(
    !templates.includes("<!subteam^") &&
      !templates.includes("oncall_support_usergroup_id") &&
      !templates.includes("Please investigate"),
    "Peg Slack messages must not mention @support-engineer",
  );
  assert(
    !templates.includes("🚨"),
    "Peg Slack titles must not use page framing",
  );
  assert(
    routedContacts.length > 0 &&
      !routedContacts.includes("victorops") &&
      !routedContacts.includes("slack_channel_critical"),
    "Routed Peg contact points must not deliver to Splunk On-Call or #alerts-critical",
  );
  assert(
    !/contact_point\s*=\s*local\.peg_retired_page_contact_point_name/.test(
      routingLocals,
    ) &&
      !definitions.includes("peg_notify_page") &&
      !definitions.includes("peg_retired_page_contact_point_name"),
    "No Peg rule may route to the retired paging contact point",
  );
});

test("Peg Grafana and Slack copy leads with the concrete cause", () => {
  const rulesDir = path.resolve(repoRoot, "alerts/rules");
  const definitions = readFileSync(
    path.join(rulesDir, "peg-rule-definitions.tf"),
    "utf8",
  );
  const copyLocals = readFileSync(
    path.join(rulesDir, "peg-copy-locals.tf"),
    "utf8",
  );
  const rules = readFileSync(path.join(rulesDir, "rules-peg.tf"), "utf8");
  const templates = readFileSync(
    path.join(rulesDir, "peg-message-templates.tf"),
    "utf8",
  );
  const slackTitleStart = templates.indexOf('{{ define "peg.slack.title" -}}');
  const slackMessageStart = templates.indexOf(
    '{{ define "peg.slack.message" }}',
  );
  const slackMessageEnd = templates.indexOf("\nEOT", slackMessageStart);
  assert(
    slackTitleStart >= 0 &&
      slackMessageStart > slackTitleStart &&
      slackMessageEnd > slackMessageStart,
    "Peg notification template defines must exist in the expected order",
  );
  const slackTitleTemplate = templates.slice(
    slackTitleStart,
    slackMessageStart,
  );
  const slackMessageTemplate = templates.slice(
    slackMessageStart,
    slackMessageEnd,
  );

  assert(
    definitions.includes("sell price is") &&
      definitions.includes("below peg") &&
      definitions.includes("buy and sell prices are") &&
      definitions.includes("pool flow") &&
      definitions.includes("does not list the"),
    "Peg Grafana summaries must use the approved cause-first market wording",
  );
  assert(
    copyLocals.includes("rate limit is reached") &&
      copyLocals.includes("price request returns") &&
      copyLocals.includes("price request is timing out") &&
      copyLocals.includes("cannot be reached") &&
      copyLocals.includes("returning invalid price data"),
    "Peg Grafana summaries must explain the bounded provider failure reason",
  );
  assert(
    /kesm\s*=\s*"KESm"/.test(copyLocals) &&
      /valr\s*=\s*"VALR"/.test(copyLocals),
    "Peg Grafana summaries must preserve canonical asset and provider casing",
  );
  assert(
    rules.includes("resolved_summary = rule.value.resolved_summary") &&
      rules.includes("asset_name") &&
      rules.includes("source_name"),
    "Peg rules must expose the cause-first copy and plain display names",
  );
  assert(
    templates.includes(".Annotations.summary") &&
      templates.includes(".Annotations.resolved_summary") &&
      !templates.includes(".CommonLabels.alertname") &&
      !templates.includes("*FIRING:") &&
      !templates.includes("*RESOLVED:"),
    "Peg notification bodies and pager titles must use the cause instead of internal alert state or rule names",
  );
  assert(
    !slackTitleTemplate.includes("Annotations.summary") &&
      !slackTitleTemplate.includes("Annotations.resolved_summary") &&
      slackTitleTemplate.includes("🔴") &&
      slackTitleTemplate.includes("🟡") &&
      slackTitleTemplate.includes("✅") &&
      slackMessageTemplate.includes(
        "*<https://monitoring.mento.org/peg-monitoring|{{ . }}>*",
      ) &&
      slackMessageTemplate.includes(
        "*<https://monitoring.mento.org/peg-monitoring|Peg monitoring needs attention>*",
      ) &&
      slackMessageTemplate.includes(
        "*<https://monitoring.mento.org/peg-monitoring|Peg monitoring recovered>*",
      ),
    "Peg Slack must keep Grafana's fixed title link on a status icon and link each human title to Peg Monitoring",
  );
});

test("Peg support-engineer input remains managed when the on-call announcer is disabled", () => {
  const infra = readFileSync(
    path.resolve(repoRoot, "alerts/infra/main.tf"),
    "utf8",
  );
  const sharedSecrets = infra.slice(
    infra.indexOf("alerts_infra_ci_shared_secret_names"),
    infra.indexOf("alerts_infra_ci_oncall_secret_names"),
  );
  const oncallSecrets = infra.slice(
    infra.indexOf("alerts_infra_ci_oncall_secret_names"),
    infra.indexOf("alerts_infra_ci_monitoring_secret_names"),
  );
  const infraVariables = readFileSync(
    path.resolve(repoRoot, "alerts/infra/variables.tf"),
    "utf8",
  );
  const supportUsergroupVariable = infraVariables.slice(
    infraVariables.indexOf('variable "oncall_support_usergroup_id"'),
    infraVariables.indexOf('variable "slack_notification_channel_id"'),
  );

  assert(
    sharedSecrets.includes('"TF_VAR_ONCALL_SUPPORT_USERGROUP_ID"'),
    "the support-engineer usergroup must be in the unconditional shared-secret set",
  );
  assert(
    !oncallSecrets.includes('"TF_VAR_ONCALL_SUPPORT_USERGROUP_ID"'),
    "the optional announcer secret set must not own the shared support-engineer usergroup",
  );
  assert(
    infra.includes("local.alerts_infra_ci_shared_secret_names,"),
    "the managed-secret union must include the shared support-engineer usergroup",
  );
  assert(
    !supportUsergroupVariable.includes('default     = ""') &&
      supportUsergroupVariable.includes('can(regex("^S[A-Z0-9]{8,}$"'),
    "the shared support-engineer usergroup must remain a required valid Slack ID",
  );
});

test("Peg Grafana consumers use a literal source activation guard", () => {
  const rulesDir = path.resolve(repoRoot, "alerts/rules");
  const policyLocals = readFileSync(
    path.join(rulesDir, "peg-policy-locals.tf"),
    "utf8",
  );
  const guardedResources = [
    ["main.tf", 'resource "grafana_folder" "peg_monitoring"'],
    [
      "peg-message-templates.tf",
      'resource "grafana_message_template" "peg_slack_message"',
    ],
    [
      "peg-contact-points.tf",
      'resource "grafana_contact_point" "peg_market_warning"',
    ],
    [
      "peg-contact-points.tf",
      'resource "grafana_contact_point" "peg_ops_warning"',
    ],
    [
      "peg-contact-points.tf",
      'resource "grafana_contact_point" "peg_critical"',
    ],
    ["peg-contact-points.tf", 'resource "grafana_contact_point" "peg_page"'],
    [
      "peg-message-templates.tf",
      'resource "grafana_message_template" "peg_victorops_message"',
    ],
    ["rules-peg.tf", 'resource "grafana_rule_group" "peg_monitoring"'],
  ];
  const sourceForFile = (file) =>
    readFileSync(path.join(rulesDir, file), "utf8");
  const definitions = readFileSync(
    path.join(rulesDir, "peg-rule-definitions.tf"),
    "utf8",
  );
  const assertLiteralActivation = (source) => {
    assert(
      /\bpeg_alerts_enabled\s*=\s*(?:true|false)\b/.test(source),
      "peg alert activation must be a literal true or false in source-controlled Terraform",
    );
  };
  const assertGuardedResource = (file, marker, source) => {
    const blocks = blocksFor(source, marker);
    assert(
      blocks.length === 1,
      `expected one ${marker} block in ${file}, found ${blocks.length}`,
    );
    assert(
      /\bfor_each\s*=\s*local\.peg_alert_instances\b/.test(blocks[0]),
      `${marker} in ${file} must use the shared Peg activation map`,
    );
  };
  const expectFailure = (mutation, message) => {
    try {
      mutation();
    } catch {
      return;
    }
    throw new Error(message);
  };

  assertLiteralActivation(policyLocals);
  assert(
    /peg_alert_instances\s*=\s*local\.peg_alerts_enabled\s*\?\s*\{\s*"peg-monitoring"\s*=\s*true\s*\}\s*:\s*\{\}/s.test(
      policyLocals,
    ),
    "peg alert instances must be one stable singleton map derived from the literal source switch",
  );
  assert(
    guardedResources.length === 8,
    `expected exactly eight Peg Grafana consumers, found ${guardedResources.length}`,
  );
  for (const [file, marker] of guardedResources) {
    assertGuardedResource(file, marker, sourceForFile(file));
  }
  assert(
    /peg_rule_definitions\s*=\s*merge\([\s\S]*?local\.peg_active_rule_definitions,[\s\S]*?local\.peg_previous_rule_definitions,[\s\S]*?local\.peg_rollover_rule_definitions,[\s\S]*?\)/.test(
      definitions,
    ) && !definitions.includes("tomap("),
    "Peg rule definitions must preserve their heterogeneous object shape before activation",
  );
  expectFailure(
    () =>
      assertLiteralActivation(
        policyLocals.replace(
          /\bpeg_alerts_enabled\s*=\s*(?:true|false)\b/,
          "peg_alerts_enabled = var.peg_alerts_enabled",
        ),
      ),
    "activation guard test must reject variable-controlled activation",
  );
  expectFailure(
    () =>
      assertGuardedResource(
        "rules-peg.tf",
        'resource "grafana_rule_group" "peg_monitoring"',
        sourceForFile("rules-peg.tf").replace(
          "for_each = local.peg_alert_instances",
          "# for_each intentionally removed",
        ),
      ),
    "activation guard test must reject an unguarded Peg Grafana consumer",
  );
});

test("peg PromQL ACK and rollover-stuck rules bind only exact active", () => {
  const failures = validatePegPromqlExpressions(
    [
      {
        file: "rules-peg.tf",
        kind: "single",
        expr: 'absent(mento_peg_policy_version{policy_version="europ-v2"})',
        pegRule: { kind: "rollover-ack" },
      },
    ],
    { active: "europ-v2", previous: "europ-v1" },
  );
  assert(
    failures.length === 0,
    `expected exact active ACK selector to pass: ${failures.join("\n")}`,
  );

  for (const matcher of ['="europ-v1"', '=~"^(?:europ-v2|europ-v1)$"']) {
    const rejected = validatePegPromqlExpressions(
      [
        {
          file: "rules-peg.tf",
          kind: "single",
          expr: `absent(mento_peg_policy_version{policy_version${matcher}})`,
          pegRule: { kind: "rollover-ack" },
        },
      ],
      { active: "europ-v2", previous: "europ-v1" },
    );
    assert(
      rejected.some((failure) => failure.includes("must equal active")),
      `expected ACK matcher ${matcher} to reject previous/union contamination`,
    );
  }
});

test("previous decisions cannot terminate on the active ACK", () => {
  for (const versions of [
    { active: "europ-v2", previous: "europ-v1" },
    { active: "europ-v2", previous: null },
  ]) {
    const failures = validatePegPromqlExpressions(
      [
        {
          file: "rules-peg.tf",
          kind: "single",
          expr: 'mento_peg_deviation_bps{policy_version="${local.peg_previous_policy_version}"} > 25 unless mento_peg_policy_version{policy_version="${local.peg_active_policy_version}"}',
          pegRule: { kind: "decision", policy: "previous" },
        },
      ],
      versions,
    );
    assert(
      failures.some((failure) =>
        failure.includes(
          "previous decision rules must not depend on mento_peg_policy_version",
        ),
      ),
      `expected previous decision plus active ACK gate to fail: ${failures.join("\n")}`,
    );
  }
});

test("CLI passes against the real repository", () => {
  const result = runCli();
  assert(
    result.status === 0,
    `expected exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert(
    /PromQL expressions parsed/.test(result.stdout),
    `expected summary output, got: ${result.stdout}`,
  );
});

test("CLI accepts extracted active, previous, and ACK scopes during rollover", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-rules-rollover-test-"));
  const policy = freshPegPolicy();
  policy.previous = structuredClone(policy.active);
  sealPolicyVersion(policy.previous, "europ-v0");
  try {
    writeFileSync(join(dir, "peg-thresholds.json"), JSON.stringify(policy));
    writeFileSync(
      join(dir, "rules-peg.tf"),
      [
        "locals {",
        '  peg_active_deviation_promql = "mento_peg_deviation_bps{policy_version=\\"${local.peg_active_policy_version}\\"} > 25"',
        '  peg_previous_deviation_promql = "mento_peg_deviation_bps{policy_version=\\"${local.peg_previous_policy_version}\\"} > 25"',
        '  peg_rollover_ack_health_expr = "absent(mento_peg_policy_version{policy_version=\\"${local.peg_active_policy_version}\\"})"',
        "}",
        "",
      ].join("\n"),
    );

    const result = runCli({
      env: {
        ALERT_RULES_LINT_RULES_DIR: dir,
        ALERT_RULES_LINT_MIN_EXPRESSIONS: "3",
        ALERT_RULES_LINT_MIN_REFERENCED: "2",
      },
    });
    assert(
      result.status === 0,
      `expected rollover CLI exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trading-mode notification templates avoid single-alert duplicate headings", () => {
  const source = readFileSync(
    path.resolve(repoRoot, "alerts/rules/message-templates-victorops.tf"),
    "utf8",
  );
  const titleStart = source.indexOf(
    '{{ define "victorops.trading_mode_alert_title" -}}',
  );
  const titleEnd = source.indexOf(
    '{{ define "victorops.trading_mode_alert_message" }}',
  );
  assert(titleStart >= 0 && titleEnd > titleStart, "title template not found");

  const titleTemplate = source.slice(titleStart, titleEnd);
  // These assertions match exact whitespace in the Terraform template.
  // If you reformat the guarded template lines, update these strings.
  assert(
    titleTemplate.includes(
      '{{ range $i, $alert := .Alerts.Firing -}}{{ if $i }}, {{ end -}}{{ $rateFeedWithSlash := reReplaceAll "([A-Z]{3,}?)([A-Z]{3})$" "$1/$2" .Labels.rateFeed -}}{{ $chain := .Labels.chain | title -}}{{ $rateFeedWithSlash }} [{{ $chain }}]{{ end -}}',
    ),
    "VictorOps firing title should render the stable affected market",
  );
  assert(
    titleTemplate.includes(
      '{{ range $i, $alert := .Alerts.Resolved -}}{{ if $i }}, {{ end -}}{{ $rateFeedWithSlash := reReplaceAll "([A-Z]{3,}?)([A-Z]{3})$" "$1/$2" .Labels.rateFeed -}}{{ $chain := .Labels.chain | title -}}{{ $rateFeedWithSlash }} [{{ $chain }}]{{ end -}}',
    ),
    "VictorOps resolved title should render the stable affected market",
  );
  assert(
    !titleTemplate.includes(": Trading halted by breaker"),
    "VictorOps title should not repeat state in entity_display_name",
  );
  assert(
    !titleTemplate.includes(": Trading resumed"),
    "VictorOps title should not repeat resolved state in entity_display_name",
  );

  const messageStart = source.indexOf(
    'resource "grafana_message_template" "victorops_trading_mode_alert_message"',
  );
  const messageEnd = source.indexOf(
    'resource "grafana_message_template" "victorops_trading_limits_alert_message"',
  );
  assert(
    messageStart >= 0 && messageEnd > messageStart,
    "message template not found",
  );
  const messageTemplate = source.slice(messageStart, messageEnd);
  const resolvedStart = messageTemplate.indexOf(
    "{{ range .Alerts.Resolved -}}",
  );
  const resolvedEnd = messageTemplate.indexOf(
    "{{ if eq $firingCount 0 }}No alerts are currently firing.",
    resolvedStart,
  );
  assert(
    resolvedStart >= 0 && resolvedEnd > resolvedStart,
    "resolved message block not found",
  );
  const resolvedTemplate = messageTemplate.slice(resolvedStart, resolvedEnd);

  assert(
    messageTemplate.includes(
      "{{ if or $mixedState (gt $firingCount 1) -}}\n{{ $rateFeedWithSlash }} [{{ $chain }}]: Trading halted by breaker{{ with .Annotations.pager_firing_summary }}. {{ . }}{{ end }}\n{{ else -}}\nTrading halted by breaker.{{ with .Annotations.pager_firing_summary }} {{ . }}{{ end }}\n{{ end -}}\n{{ if $chainlinkURL -}}",
    ),
    "VictorOps state_message should carry per-feed firing context when multi-alert or mixed",
  );
  assert(
    messageTemplate.includes(
      "{{ if or $mixedState (gt $resolvedCount 1) -}}\n{{ $rateFeedWithSlash }} [{{ $chain }}]: Trading resumed\n{{ else -}}\nTrading resumed.\n{{ end -}}",
    ),
    "VictorOps state_message should carry resolved state outside entity_display_name",
  );
  assert(
    resolvedTemplate.includes("- Chainlink data source: {{ $chainlinkURL }}"),
    "VictorOps resolved state_message should include Chainlink URLs when available",
  );
  assert(
    source.includes(
      "{{ if eq $firingCount 0 }}No alerts are currently firing.",
    ),
    "the resolved footer should use the computed firing count",
  );
});

test("oracle expiry notifications lead with human impact and action", () => {
  const victorops = readFileSync(
    path.resolve(repoRoot, "alerts/rules/message-templates-victorops.tf"),
    "utf8",
  );
  assert(
    victorops.includes("P1 {{ range") &&
      victorops.includes("oracle report expired"),
    "VictorOps title should identify the page, chain, feed, and failure",
  );
  assert(
    victorops.includes(
      "{{ if and (len .Alerts.Firing) (len .Alerts.Resolved) }} | {{ end -}}",
    ),
    "VictorOps title should surface both states in mixed notification batches",
  );
  assert(
    victorops.includes("Swaps using this feed may revert") &&
      victorops.includes("ACTION: Check whether relay-"),
    "VictorOps message should state impact and the next action",
  );
  assert(
    !victorops.includes("FIRING: Stale price for"),
    "VictorOps message should not use the old ambiguous stale-price copy",
  );
  const staleMessageStart = victorops.indexOf(
    'resource "grafana_message_template" "victorops_oracle_stale_price_alert_message"',
  );
  const staleMessageEnd = victorops.indexOf(
    'resource "grafana_message_template" "victorops_oracle_relayer_low_balance_alert_message"',
  );
  assert(
    staleMessageStart >= 0 && staleMessageEnd > staleMessageStart,
    "stale-price VictorOps message template not found",
  );
  const staleMessage = victorops.slice(staleMessageStart, staleMessageEnd);
  assert(
    !staleMessage.includes("No alerts are currently firing."),
    "resolve-only pages should start directly with the recovery message",
  );
  const slack = readFileSync(
    path.resolve(repoRoot, "alerts/rules/message-templates-slack.tf"),
    "utf8",
  );
  assert(
    slack.includes(
      "If this is an FX feed during the weekend market closure, snooze it and escalate the monitoring configuration",
    ),
    "Slack should carry the same weekend-FX routing guidance as VictorOps",
  );
});

test("Slack trading-mode bodies suppress duplicate single-alert headings", () => {
  const source = readFileSync(
    path.resolve(repoRoot, "alerts/rules/message-templates-slack.tf"),
    "utf8",
  );
  assert(
    source.includes(
      "{{ if or $mixedState (gt $firingCount 1) -}}\n*{{ if $mixedState }}🚨 {{ end }}{{ $rateFeedWithSlash }} [{{ $chain }}]: Trading halted by breaker*\n{{ end -}}\n{{ if $chainlinkURL -}}",
    ),
    "single firing Slack bodies should start with next action instead of repeating the title",
  );
  assert(
    source.includes(
      "{{ if or $mixedState (gt $resolvedCount 1) -}}\n*{{ if $mixedState }}✅ {{ end }}{{ $rateFeedWithSlash }} [{{ $chain }}]: Trading resumed*\n{{ end -}}\n{{ end -}}\n{{ end -}}\n\n{{ if eq $firingCount 0 }}No alerts are currently firing",
    ),
    "single resolved Slack bodies should not repeat the resolved title line",
  );
  assert(
    source.includes(
      "<{{ $chainlinkURL }}|Chainlink {{ $rateFeedWithSlash }} data source>",
    ),
    "native Slack trading-mode firing body should keep Chainlink links",
  );
});

test("Polygon-family EUROPEUR staleness bypasses relayer remediation", () => {
  const ruleSource = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-oracle-relayers.tf"),
    "utf8",
  );
  const ruleGuardStart = ruleSource.indexOf("{{ if and");
  const ruleGuardEnd = ruleSource.indexOf(" }}", ruleGuardStart);
  const fixedReportGuard = ruleSource.slice(ruleGuardStart, ruleGuardEnd);
  assert(
    ruleGuardStart >= 0 &&
      ruleGuardEnd > ruleGuardStart &&
      fixedReportGuard.includes("$labels.chain") &&
      fixedReportGuard.includes("polygon") &&
      fixedReportGuard.includes("polygon-testnet") &&
      fixedReportGuard.includes("$labels.rateFeed") &&
      fixedReportGuard.includes("EUROPEUR"),
    "the fixed-report exception should cover Polygon mainnet and Amoy EUROPEUR",
  );
  assert(
    ruleSource.includes(
      "Check the deployment/migration owner responsible for the fixed 1.0 SortedOracles report.",
    ) && ruleSource.includes("Check whether the oracle relayer is executing"),
    "Polygon-family EUROPEUR should point to the fixed-report owner while other feeds keep relayer guidance",
  );

  for (const relativePath of [
    "alerts/rules/message-templates-slack.tf",
    "alerts/rules/message-templates-victorops.tf",
  ]) {
    const source = readFileSync(path.resolve(repoRoot, relativePath), "utf8");
    const branchStart = source.indexOf(
      '{{ if and (or (eq .Labels.chain "polygon") (eq .Labels.chain "polygon-testnet")) (eq .Labels.rateFeed "EUROPEUR") -}}',
    );
    const branchEnd = source.indexOf("{{ else -}}", branchStart);
    assert(
      branchStart >= 0 && branchEnd > branchStart,
      relativePath + " should have a Polygon-family EUROPEUR branch",
    );
    const fixedReportBranch = source.slice(branchStart, branchEnd);
    assert(
      fixedReportBranch.includes("SortedOracles") &&
        fixedReportBranch.includes("deployment/migration owner"),
      relativePath +
        " should route Polygon-family EUROPEUR to the fixed-report owner",
    );
    assert(
      !fixedReportBranch.includes("relayer") &&
        !fixedReportBranch.includes("relay-") &&
        !fixedReportBranch.includes("cloud function") &&
        !fixedReportBranch.includes("Logs:"),
      relativePath +
        " should not send Polygon-family EUROPEUR through relayer remediation",
    );
  }
});

test("trading-mode Splunk pages repeat slowly per rate feed", () => {
  const source = readFileSync(
    path.resolve(repoRoot, "alerts/rules/notification-policies.tf"),
    "utf8",
  );
  const matchingBlocks = blocksFor(source, 'dynamic "policy"').filter(
    (block) =>
      /\bcontact_point\s*=\s*grafana_contact_point\.splunk_on_call\.name/.test(
        block,
      ) &&
      /\blabel\s*=\s*"service"[\s\S]*?\bvalue\s*=\s*"exchanges"/.test(block) &&
      /\blabel\s*=\s*"severity"[\s\S]*?\bvalue\s*=\s*"page"/.test(block),
  );
  const routeOf = (block) =>
    /\blabel\s*=\s*"route"\s*\n\s*match\s*=\s*"="\s*\n\s*value\s*=\s*"([a-z_]+)"/.exec(
      block,
    )?.[1];
  assert(
    JSON.stringify(matchingBlocks.map(routeOf).sort()) ===
      JSON.stringify(["pager", "pager_reminder"]),
    "trading-mode Splunk routes must be exactly the route=pager page and the route=pager_reminder daily reminder",
  );

  for (const block of matchingBlocks) {
    assert(
      /\bgroup_by\s*=\s*\[\s*"alertname"\s*,\s*"chain"\s*,\s*"rateFeed"\s*\]/.test(
        block,
      ),
      "trading-mode pages should group by rateFeed so new pairs page immediately",
    );
    assert(
      /\bgroup_wait\s*=\s*"30s"/.test(block),
      "trading-mode pages should keep the initial page fast",
    );
    assert(
      /\bgroup_interval\s*=\s*"5m"/.test(block),
      "trading-mode pages should keep resolve and group updates prompt",
    );
    assert(
      !/\bcontinue\s*=\s*true/.test(block),
      "trading-mode Splunk policies must be terminal so pager copies never reach Slack",
    );
  }

  const page = matchingBlocks.find((block) => routeOf(block) === "pager");
  const reminder = matchingBlocks.find(
    (block) => routeOf(block) === "pager_reminder",
  );
  assert(
    /\brepeat_interval\s*=\s*"5d"/.test(page),
    "the 24h-held page must repeat only at Grafana's 5d maximum: any shorter repeat can page during the recovery tail",
  );
  assert(
    /\brepeat_interval\s*=\s*"1d"/.test(reminder),
    "the still-halted reminder must repeat daily while the feed stays halted",
  );
});

test("trading-mode alerts keep incidents open across short flaps", () => {
  const tradingModeRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-trading-modes.tf"),
    "utf8",
  );
  assert(
    /^(?![ \t]*#).*\bfor\s*=\s*"5m"/m.test(tradingModeRules),
    "trading-mode alerts should still page quickly after a sustained halt",
  );
  assert(
    /^(?![ \t]*#).*\bkeep_firing_for\s*=\s*"1h"/m.test(tradingModeRules),
    "trading-mode alerts should keep incidents open across short breaker flaps",
  );
  assert(
    /^(?![ \t]*#).*\bkeep_firing_for\s*=\s*"24h"/m.test(tradingModeRules),
    "trading-mode pager rules should hold the Splunk incident open for a day so re-trips do not page again",
  );
  const reminder = ruleBlockNamed(
    tradingModeRules,
    /\bname\s*=\s*"Trading Mode Still Halted \[/,
  );
  assert(
    !/\bkeep_firing_for\b/.test(reminder) && !/\bfor\s*=/.test(reminder),
    "the still-halted reminder must resolve on the first resumed sample: no keep_firing_for, no pending period",
  );
  assert(
    /min_over_time\(BreakerBox_getRateFeedTradingMode\{[\s\S]*?\}\[24h\]\)/.test(
      reminder,
    ) &&
      /offset 24h/.test(reminder) &&
      /last_over_time\(BreakerBox_getRateFeedTradingMode\{[\s\S]*?\}\[10m\]\)/.test(
        reminder,
      ),
    "the still-halted reminder must require every sample of the last 24h halted, a series that existed a day ago, and a current sample",
  );
});

// Rule blocks are written as `rule {` directly, or as `content {` inside a
// `dynamic "rule"` loop. Comments are stripped first so a rationale comment
// quoting an attribute cannot satisfy an assertion.
function ruleBlockNamed(source, namePattern) {
  const stripped = stripComments(source);
  const blocks = [
    ...blocksFor(stripped, "rule {"),
    ...blocksFor(stripped, "content {"),
  ].filter((block) => namePattern.test(block));
  assert(
    blocks.length === 1,
    `expected exactly one rule block matching ${namePattern}, got ${blocks.length}`,
  );
  return blocks[0];
}

test("CDP System Parameters Not Loaded keeps the approved warning contract", () => {
  const source = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-cdps.tf"),
    "utf8",
  );
  const rule = ruleBlockNamed(
    source,
    /\bname\s*=\s*"CDP System Parameters Not Loaded"/,
  );
  assert(
    rule.includes(
      'expr    = "mento_cdp_system_params_loaded and on() ((time() - mento_cdp_last_successful_poll >= 0) and (time() - mento_cdp_last_successful_poll < 90))"',
    ),
    "the CDP readiness rule must require fresh CDP publication and read the system_params_loaded gauge",
  );
  assert(
    /mento_cdp_system_params_loaded/.test(rule) &&
      /mento_cdp_last_successful_poll/.test(rule),
    "the CDP readiness rule must pin both CDP metric names",
  );
  assert(
    /\bfor\s*=\s*"10m"/.test(rule),
    "the CDP readiness warning must require 10 minutes",
  );
  assert(
    /\bno_data_state\s*=\s*"KeepLast"/.test(rule) &&
      /\bexec_err_state\s*=\s*"OK"/.test(rule),
    "the CDP readiness warning must hold its state through missing data and treat evaluation errors as OK",
  );
  assert(
    /evaluator\s*=\s*\{\s*params\s*=\s*\[0\.5\]\s*,\s*type\s*=\s*"lt"/.test(
      rule,
    ),
    "the CDP readiness warning must fire below 0.5",
  );
  assert(
    /\bservice\s*=\s*"cdps"/.test(rule) &&
      /\bseverity\s*=\s*"warning"/.test(rule) &&
      /\blocal\.notify_warning_cdps\.contact_point/.test(rule),
    "the CDP readiness warning must use service=cdps, warning severity, and notify_warning_cdps",
  );
});

// A state rule describes a market that stays unhealthy, so a data gap must not
// close or restart its alert. An event rule looks back over a window of its own,
// so holding it would report an event that has already left the window.
test("CDP state alerts survive a data gap and event alerts do not outlive it", () => {
  const source = stripComments(
    readFileSync(path.resolve(repoRoot, "alerts/rules/rules-cdps.tf"), "utf8"),
  );
  const expected = {
    "CDP System Shutdown": "KeepLast",
    "CDP System Parameters Not Loaded": "KeepLast",
    "CDP Stability Pool Below Floor": "KeepLast",
    "CDP Stability Pool Thin": "KeepLast",
    "CDP Liquidations Detected": "OK",
    "CDP User Redemptions Detected": "OK",
    "CDP Redemption Shortfall Subsidized": "OK",
  };
  const actual = {};
  const expressions = {};
  for (const rule of blocksFor(source, "rule {")) {
    const [, name] = rule.match(/\bname\s*=\s*"([^"]+)"/);
    [, actual[name]] = rule.match(/\bno_data_state\s*=\s*"([^"]+)"/);
    [, expressions[name]] = rule.match(/\bexpr\s*=\s*"([^\n]+)"\n/);
  }
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `every CDP rule must choose how it treats missing data, got ${JSON.stringify(actual)}`,
  );

  // Under KeepLast an empty query freezes the rule. A comparison would drop the
  // healthy markets and hold a recovered alert open for good. The freshness gate
  // of the SystemParams rule is the one exception: it does not look at health.
  for (const name of [
    "CDP System Shutdown",
    "CDP Stability Pool Below Floor",
    "CDP Stability Pool Thin",
  ]) {
    assert(
      !/[<>]|==|!=|\b(?:and|unless)\b/.test(expressions[name]),
      `${name} must return a value for healthy markets, got ${expressions[name]}`,
    );
  }
  for (const name of [
    "CDP Liquidations Detected",
    "CDP User Redemptions Detected",
    "CDP Redemption Shortfall Subsidized",
  ]) {
    assert(
      /^increase\(\w+\[\d+h\]\)$/.test(expressions[name]),
      `${name} must bridge a short gap with its own window, got ${expressions[name]}`,
    );
  }
});

test("flap-prone criticals keep incidents open across short recoveries", () => {
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const relayerRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-oracle-relayers.tf"),
    "utf8",
  );

  assert(
    /\bkeep_firing_for\s*=\s*"1h"/.test(
      ruleBlockNamed(fpmmRules, /\bname\s*=\s*"Rebalancer Stale"/),
    ),
    "Rebalancer Stale should hold the incident open for 1h across short recoveries",
  );

  assert(
    /\bkeep_firing_for\s*=\s*"30m"/.test(
      ruleBlockNamed(relayerRules, /\bname\s*=\s*"Oldest Report Expired \[/),
    ),
    "Oldest Report Expired should absorb relayer catch-up cycles for 30m",
  );

  const criticalRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Depletion Risk"/,
  );
  const pageRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Nearly One-Sided"/,
  );
  assert(
    !/\bkeep_firing_for\s*=/.test(criticalRule),
    "Pool Depletion Risk must resolve immediately when it crosses into the page band",
  );
  assert(
    /\bkeep_firing_for\s*=\s*"2m"/.test(pageRule),
    "Pool Nearly One-Sided must require two continuously healthy minutes before resolving",
  );
  assert(
    /\bmissing_series_evals_to_resolve\s*=\s*2\b/.test(pageRule),
    "Pool Nearly One-Sided must also require two missing-series evaluations before resolving",
  );
  for (const [annotation, copy] of [
    [
      "non_threshold_resolved_title",
      "Pool Alert Stopped Without Recovery Confirmation",
    ],
    [
      "non_threshold_resolved_summary",
      "This does not confirm that the pool recovered.",
    ],
  ]) {
    assert(
      new RegExp(`\\b${annotation}\\s*=\\s*"[^"]*${copy}`).test(pageRule),
      `Pool Nearly One-Sided must supply ${annotation} to the notification templates`,
    );
  }
});

test("one healthy depletion evaluation cannot resolve and reopen a 100/0 page", () => {
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const mainRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/main.tf"),
    "utf8",
  );
  const pageRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Nearly One-Sided"/,
  );
  const [, hold] = pageRule.match(/\bkeep_firing_for\s*=\s*"([^"]+)"/) ?? [];
  assert(hold, "Pool Nearly One-Sided must declare a recovery hold");
  const keepSeconds = durationSeconds(hold);

  const transient = simulateRecoveryHold(
    [0, 0.5, 0].map((share) => share < 0.1),
    keepSeconds,
  );
  assert(
    !transient.some(([, state]) => state === "Normal"),
    `100/0 -> transient healthy -> 100/0 must not resolve: ${JSON.stringify(transient)}`,
  );

  const sustained = simulateRecoveryHold(
    [0, 0.5, 0.5, 0.5].map((share) => share < 0.1),
    keepSeconds,
  );
  assert(
    JSON.stringify(sustained) ===
      JSON.stringify([
        [60, "Recovering"],
        [180, "Normal"],
      ]),
    `recovery must require two full healthy minutes: ${JSON.stringify(sustained)}`,
  );

  const criticalPendingSeconds = durationSeconds(
    ruleBlockNamed(fpmmRules, /\bname\s*=\s*"Pool Depletion Risk"/).match(
      /\bfor\s*=\s*"([^"]+)"/,
    )?.[1] ?? "",
  );
  assert(
    keepSeconds < criticalPendingSeconds,
    "the page recovery hold must expire before the adjacent critical tier can finish pending",
  );
  assert(
    /pool_depletion_critical_active_promql\s*=\s*"[^"]*< 0\.1\) \* 0 \+ 1\)/.test(
      mainRules,
    ),
    "known page-band samples must emit a non-breaching critical value instead of MissingSeries",
  );
  const oscillatingShares = Array.from({ length: 20 }, (_, index) =>
    index % 2 === 0 ? 0.15 : 0.05,
  );
  let consecutiveCriticalSeconds = 0;
  assert(
    !oscillatingShares.some((share) => {
      consecutiveCriticalSeconds =
        share >= 0.1 && share < 0.2 ? consecutiveCriticalSeconds + 60 : 0;
      return consecutiveCriticalSeconds >= criticalPendingSeconds;
    }),
    "alternating critical/page evaluations must reset critical Pending before it can fire",
  );

  const [, missingSeriesEvalsRaw] =
    pageRule.match(/\bmissing_series_evals_to_resolve\s*=\s*(\d+)/) ?? [];
  const missingSeriesEvals = Number(missingSeriesEvalsRaw);
  assert(
    !resolvesAsMissingSeries([false, true], missingSeriesEvals),
    "one missing evaluation followed by the 100/0 series returning must not resolve",
  );
  assert(
    resolvesAsMissingSeries([false, false], missingSeriesEvals),
    "two continuously missing evaluations should resolve with neutral MissingSeries copy",
  );
});

test("pool transition Slack titles render recovery events as resolved", () => {
  const transitionRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms-deviation-transitions.tf"),
    "utf8",
  );
  for (const namePattern of [
    /\bname\s*=\s*"Deviation Breach State Changed"/,
    /\bname\s*=\s*"Deviation Breach Critical State Changed"/,
  ]) {
    assert(
      /\btransition_reason\s*=\s*"\{\{- if \$values\.Info -\}\}\{\{ index \$values\.Info\.Labels \\"reason\\" \}\}\{\{- end -\}\}"/.test(
        ruleBlockNamed(transitionRules, namePattern),
      ),
      `${namePattern} must expose the bounded transition reason to the notification template`,
    );
  }

  const contactPoints = stripComments(
    readFileSync(
      path.resolve(repoRoot, "alerts/rules/contact-points.tf"),
      "utf8",
    ),
  );
  const [poolTransitionContactPoint] = blocksFor(
    contactPoints,
    'resource "grafana_contact_point" "slack_pools_transition"',
  );
  assert(
    poolTransitionContactPoint,
    "grafana_contact_point.slack_pools_transition should exist",
  );
  assert(
    /\bdisable_resolve_message\s*=\s*true/.test(poolTransitionContactPoint),
    "transition delivery must remain one-shot rather than sending a second resolve message",
  );
  assert(
    /\btitle\s*=\s*"\{\{ if eq \(index \.CommonAnnotations \\"transition_reason\\"\) \\"recovered\\" \}\}✅\{\{ else if eq \.Status \\"firing\\" \}\}🟡\{\{ else \}\}✅\{\{ end \}\}"/.test(
      poolTransitionContactPoint,
    ),
    "a recovered firing transition must render green while other firing transitions stay yellow",
  );
});

// A token-count share is the exchange rate, not depletion: a balanced
// JPYm/USDm pool reads 0.4% / 99.6% by count and would page forever. PR #1940
// shipped exactly that and was corrected in #1944 before the production apply.
// These assertions pin the value-weighted input so the cheaper-looking gauge
// cannot be swapped back in, and pin the annotation to the same numbers the
// threshold used.
test("pool depletion tiers measure value share, not token-count share", () => {
  const main = readFileSync(
    path.resolve(repoRoot, "alerts/rules/main.tf"),
    "utf8",
  );
  const stripped = stripComments(main);
  const depletionExpressions = [
    ...stripped.matchAll(
      /\bpool_depletion_(?:page|critical)_active_promql\s*=\s*(.+)/g,
    ),
  ].map(([, value]) => value);
  assert(
    depletionExpressions.length === 2,
    `expected both depletion band expressions, got ${depletionExpressions.length}`,
  );
  // Both bands resolve through the same local, so resolve it once and assert
  // on the expression the rules actually evaluate.
  const [, minShareExpression] = stripped.match(
    /\bpool_min_reserve_value_share_promql\s*=\s*"([^"]+)"/,
  ) ?? [null, null];
  assert(
    minShareExpression !== null,
    "the depletion bands should read a value-weighted min-share local",
  );
  for (const gauge of [
    "mento_pool_reserve_value_share_token0",
    "mento_pool_reserve_value_share_token1",
  ]) {
    assert(
      minShareExpression.includes(gauge),
      `depletion min-share expression must read ${gauge}`,
    );
  }
  assert(
    !/mento_pool_reserve_share_token[01]/.test(minShareExpression),
    "depletion must not read the raw token-count share gauges — on an off-parity pair they measure the exchange rate, not depletion",
  );
  // Both bands read the 24h maximum of the value-weighted min share, so a band
  // only fires after a full day in it (Philip, 2026-11-19).
  const [, dayMaxExpression] = stripped.match(
    /\bpool_min_reserve_value_share_24h_max_promql\s*=\s*"([^"]+)"/,
  ) ?? [null, null];
  assert(
    dayMaxExpression !== null,
    "the depletion bands should read a 24h-maximum min-share local",
  );
  assert(
    dayMaxExpression.includes(
      "max_over_time((${local.pool_min_reserve_value_share_promql})[24h:5m])",
    ),
    `the 24h-maximum local must take max_over_time of the value-weighted min share over 24h: ${dayMaxExpression}`,
  );
  assert(
    /count_over_time\(\(\$\{local\.pool_min_reserve_value_share_promql\}\)\[24h:5m\]\)\s*>=\s*\d+/.test(
      dayMaxExpression,
    ),
    `the 24h-maximum local must require sample coverage over the day: ${dayMaxExpression}`,
  );
  assert(
    dayMaxExpression.includes(
      "last_over_time((${local.pool_min_reserve_value_share_promql})[5m:5m] offset 24h)",
    ),
    `the 24h-maximum local must require the series to have existed 24h ago, so a new or returning series cannot page early: ${dayMaxExpression}`,
  );
  for (const expression of depletionExpressions) {
    assert(
      expression.includes("pool_min_reserve_value_share_24h_max_promql"),
      `depletion band expression should resolve through the 24h value-weighted local: ${expression}`,
    );
  }

  // The summary names the thin side from the same value shares the threshold
  // used. Reading R0/R1 here would name the wrong token on an off-parity pair.
  const [, summary] = stripped.match(
    /\bpool_depletion_summary_annotation\s*=\s*<<-EOT\n([\s\S]*?)\n\s*EOT/,
  ) ?? [null, null];
  assert(summary !== null, "pool_depletion_summary_annotation should exist");
  assert(
    summary.includes("$values.V0") && summary.includes("$values.V1"),
    "depletion summary must read the V0/V1 value-share annotation queries",
  );
  assert(
    !summary.includes("$values.R0") && !summary.includes("$values.R1"),
    "depletion summary must not name the thin side from token-count shares",
  );

  // Every annotation ref the summary reads has to be supplied to both rules,
  // or Grafana renders the fallback copy instead of the numbers.
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  for (const namePattern of [
    /\bname\s*=\s*"Pool Depletion Risk"/,
    /\bname\s*=\s*"Pool Nearly One-Sided"/,
  ]) {
    assert(
      ruleBlockNamed(fpmmRules, namePattern).includes(
        "local.pool_depletion_value_share_annotation_queries",
      ),
      `${namePattern} must attach the value-share annotation queries`,
    );
  }
});

// Optional rebalance context is sparse by design: a healthy or not-yet-probed
// pool has no `mento_pool_rebalance_blocked > 0` series. Grafana can propagate
// that empty annotation query as NoData for the whole rule, so the depletion
// rules must not evaluate it at all. Their state is decided by A alone.
test("depletion state ignores empty optional rebalance context", () => {
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const criticalRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Depletion Risk"/,
  );
  const pageRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Nearly One-Sided"/,
  );

  for (const [name, rule] of [
    ["Pool Depletion Risk", criticalRule],
    ["Pool Nearly One-Sided", pageRule],
  ]) {
    const annotationQueryGroups = [
      ...rule.matchAll(/\blocal\.([a-z0-9_]+_annotation_queries)\b/g),
    ].map(([, localName]) => localName);
    assert(
      JSON.stringify(annotationQueryGroups) ===
        JSON.stringify([
          "pool_depletion_value_share_annotation_queries",
          "deviation_reserve_annotation_queries",
        ]),
      `${name} must evaluate only always-present reserve/value-share annotation queries; got ${annotationQueryGroups.join(", ")}`,
    );
    assert(
      /\bcondition\s*=\s*"threshold"/.test(rule) &&
        /\bexpression\s*=\s*"A"/.test(rule),
      `${name} state must remain controlled only by reserve/value-share query A`,
    );
    assert(
      !/\brebalance_reason\s*=/.test(rule),
      `${name} must not declare rebalance context without its optional query data`,
    );
  }

  const [, pageThresholdRaw, pageComparator] = pageRule.match(
    /evaluator\s*=\s*\{\s*params\s*=\s*\[([0-9.]+)\]\s*,\s*type\s*=\s*"([^"]+)"/,
  ) ?? [null, null, null];
  assert(
    pageThresholdRaw !== null && pageComparator === "lt",
    "Pool Nearly One-Sided must keep its less-than page threshold",
  );

  const pageThreshold = Number(pageThresholdRaw);
  assert(
    pageThreshold === 0.1,
    "Pool Nearly One-Sided must keep its 10% page threshold",
  );
  const pageState = (minReserveValueShare) =>
    minReserveValueShare < pageThreshold ? "Alerting" : "Normal";

  assert(
    pageState(0.09) === "Alerting",
    "A < 0.1 must remain Alerting when optional rebalance context is empty",
  );
  assert(
    pageState(0.1) === "Normal" && pageState(0.11) === "Normal",
    "only A >= 0.1 may resolve Pool Nearly One-Sided",
  );
});

// Rules that still carry the rebalance-reason query B (Deviation Breach,
// Rebalancer Stale, Rebalance Ineffective) need B to return a series for every
// pool, or Grafana marks the whole rule NoData while no pool is blocked and the
// page silently resolves or never fires.
test("rebalance-reason query B always returns a series per pool", () => {
  const stripped = stripComments(
    readFileSync(path.resolve(repoRoot, "alerts/rules/main.tf"), "utf8"),
  );
  const [, expression] = stripped.match(
    /\bref_id\s*=\s*"B"\s*expr\s*=\s*"([^"]+)"/,
  ) ?? [null, null];
  assert(expression !== null, "deviation_annotation_queries must define B");
  assert(
    expression.includes("mento_pool_rebalance_blocked > 0"),
    "B must keep the blocked series and their reason labels",
  );
  assert(
    /\bor\s+on\s*\(\s*chain_id\s*,\s*pool_id\s*,\s*pair\s*\)\s*\(\s*mento_pool_deviation_breach_start\s*\*\s*0\s*\)/.test(
      expression,
    ),
    "B must fall back to one zero series per pool so it is never empty",
  );
});

// `KeepLast` freezes a rule while any of its queries is empty. That holds an
// open alert through a data gap, but a query that is also empty when every pool
// is healthy would hold a recovered alert open forever. So the switch and the
// always-present queries belong together.
test("open pool alerts survive a data gap and still close on recovery", () => {
  const read = (file) =>
    stripComments(readFileSync(path.resolve(repoRoot, file), "utf8"));
  const main = read("alerts/rules/main.tf");
  const fpmmRules = read("alerts/rules/rules-fpmms.tf");
  const stale = ruleBlockNamed(fpmmRules, /\bname\s*=\s*"Rebalancer Stale"/);
  const breach = ruleBlockNamed(fpmmRules, /\bname\s*=\s*"Deviation Breach"/);

  for (const [name, rule] of Object.entries({ stale, breach })) {
    assert(
      /\bno_data_state\s*=\s*"KeepLast"/.test(rule),
      `${name} must hold an open alert through a data gap`,
    );
    assert(
      /\bexpr\s*=\s*local\.deviation_breach_age_promql\b/.test(rule),
      `${name} must read the breach age that stays present without a breach`,
    );
  }
  assert(
    /\bmissing_series_evals_to_resolve\s*=\s*1440\b/.test(stale),
    "a vanished pool bypasses KeepLast, so the missing-series counter must hold it for a day",
  );
  assert(
    stale.includes(
      "or on(chain_id, pool_id, pair) (mento_pool_deviation_breach_start * 0)",
    ),
    "Rebalancer Stale A must read 0 for a pool that is not stale",
  );
  assert(
    /deviation_breach_age_promql\s*=\s*"[^"]*> bool 0\)"/.test(main),
    "the breach age must read 0, not vanish, for a pool that is not in breach",
  );

  const balances = [
    ...main.matchAll(/\bref_id\s*=\s*"(Res\w+)"\s*expr\s*=\s*"([^\n]+)"\n/g),
  ];
  assert(balances.length === 5, "expected the five reserve-balance queries");
  for (const [, refId, expression] of balances) {
    assert(
      /\) or on\(chain_id, pool_id, pair\) \(mento_pool_deviation_breach_start \* 0 - 1\)$/.test(
        expression,
      ),
      `${refId} must fall back to -1 so an Aegis outage cannot blank the rule`,
    );
    const uses = main.split(`$values.${refId} (`).length - 1;
    const guards =
      main.split(`$values.${refId} (ge $values.${refId}.Value 0.0)`).length - 1;
    assert(
      uses > 0 && uses === guards,
      `${refId} must be checked for the -1 sentinel before it is printed`,
    );
  }
});

// The depletion bands read gauges the bridge withholds whenever a pool has no
// live median or an unread `invertRateFeed`, and `no_data_state = "OK"` turns
// that withholding into no notification at all. A funded pool can therefore
// lose depletion coverage entirely without anything saying so. These
// assertions pin the visibility rule that reports the gap.
test("a funded pool that publishes no value share surfaces as a warning", () => {
  const stripped = stripComments(
    readFileSync(path.resolve(repoRoot, "alerts/rules/main.tf"), "utf8"),
  );
  const [, expression] = stripped.match(
    /\bpool_value_share_missing_active_promql\s*=\s*"([^"]+)"/,
  ) ?? [null, null];
  assert(
    expression !== null,
    "a local should express 'pool has reserves but no value share'",
  );

  // The gap is the difference between the two gauge families, so the
  // expression is only meaningful while it reads both.
  for (const gauge of [
    "mento_pool_reserve_share_token0",
    "mento_pool_reserve_share_token1",
    "mento_pool_reserve_value_share_token0",
    "mento_pool_reserve_value_share_token1",
  ]) {
    assert(
      expression.includes(gauge),
      `the coverage-gap expression must read ${gauge}`,
    );
  }

  // Both families carry `token_symbol` and their own `__name__`, so a bare
  // `unless` compares full label sets, never matches, and fires on every
  // funded pool. The join has to be restricted to the pool fingerprint.
  assert(
    expression.includes("unless on(chain_id, pool_id, pair)"),
    "the coverage-gap join must match on the pool fingerprint only, or it fires on every funded pool",
  );

  // `max`, not `min`: a fully one-sided pool reads 0.0 on its thin side, and
  // the rule's `> 0` threshold would then skip exactly the pool with the worst
  // depletion exposure. The fat side is >= 0.5 for any funded pool.
  assert(
    /^max without\(token_symbol\)/.test(expression),
    "the coverage-gap expression must aggregate the fat side — a min would read 0 on a one-sided pool and never cross the > 0 threshold",
  );

  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const rule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Value Share Missing"/,
  );
  assert(rule, "rules-fpmms.tf should carry the coverage-gap rule");
  assert(
    rule.includes("local.pool_value_share_missing_active_promql"),
    "the coverage-gap rule must evaluate the coverage-gap local",
  );
  assert(
    /\bseverity\s*=\s*"warning"/.test(rule),
    "a missing-coverage report is a warning, not a page — nothing is on fire yet",
  );
  assert(
    /\blocal\.notify_warning_pools_pool\b/.test(rule),
    "the coverage-gap rule should route to the pools warning channel like every other pool-mechanics warning",
  );
  assert(
    /\bfor\s*=\s*"30m"/.test(rule),
    "the coverage gap is structural, so the dwell must be long enough to absorb a bridge restart or a run of missed scrapes",
  );
  assert(
    /\bno_data_state\s*=\s*"OK"/.test(rule),
    "no series at all means no funded pools reported, which is the fpmms convention for OK",
  );
  assert(
    !/\bkeep_firing_for\s*=/.test(rule),
    "no warning rule in rules-fpmms.tf holds its incident open",
  );

  // The V0/V1 queries select exactly the series this rule fires on the ABSENCE
  // of. Attaching them hands Grafana a guaranteed-empty annotation query, which
  // can NoData the whole rule (see alerts/AGENTS.md).
  assert(
    !rule.includes("local.pool_depletion_value_share_annotation_queries"),
    "the coverage-gap rule must not attach annotation queries that are empty by construction whenever it fires",
  );
});

test("long-lived pool criticals repeat twice daily, short-lived ones hourly", () => {
  const contactPoints = readFileSync(
    path.resolve(repoRoot, "alerts/rules/contact-points.tf"),
    "utf8",
  );
  const stripped = stripComments(contactPoints);
  const [poolRoute] = blocksFor(stripped, "notify_critical_pool = ");
  const [slowRoute] = blocksFor(stripped, "notify_critical_pool_slow = ");
  assert(poolRoute, "notify_critical_pool local should exist");
  assert(slowRoute, "notify_critical_pool_slow local should exist");
  assert(
    /\brepeat_interval\s*=\s*"1h"/.test(poolRoute),
    "the shared pool-critical route must keep its hourly repeat for other consumers",
  );
  assert(
    /\brepeat_interval\s*=\s*"12h"/.test(slowRoute),
    "a weeks-long pool breach should re-notify #alerts-critical twice a day, not 24 times",
  );

  // The slow variant must differ from the shared one in repeat cadence only.
  // Compare every attribute the two locals declare rather than a hand-listed
  // subset, so an attribute added to one local and not the other is caught
  // without anyone remembering to extend this test.
  const attributesExceptRepeat = (block) =>
    Object.fromEntries(
      // Slice past the `<name> = {` header so the local's own name is not
      // read as an attribute — the two locals have different names by design.
      [
        ...block
          .slice(block.indexOf("{") + 1)
          .matchAll(/^\s*(\w+)\s*=\s*(.+?)\s*$/gm),
      ]
        .map(([, key, value]) => [key, value])
        .filter(([key]) => key !== "repeat_interval"),
    );
  const poolAttributes = attributesExceptRepeat(poolRoute);
  const slowAttributes = attributesExceptRepeat(slowRoute);
  // Named-presence check and union comparison cover different failures: this
  // catches a required attribute missing from BOTH locals (or a regex that
  // silently parsed nothing), the loop below catches the two diverging.
  for (const key of [
    "contact_point",
    "group_by",
    "group_wait",
    "group_interval",
  ]) {
    assert(
      Object.hasOwn(poolAttributes, key) && Object.hasOwn(slowAttributes, key),
      `both pool-critical routes should declare ${key}`,
    );
  }
  for (const key of new Set([
    ...Object.keys(poolAttributes),
    ...Object.keys(slowAttributes),
  ])) {
    assert(
      poolAttributes[key] === slowAttributes[key],
      `notify_critical_pool_slow should differ from notify_critical_pool in repeat_interval only, but ${key} differs: ${poolAttributes[key]} vs ${slowAttributes[key]}`,
    );
  }

  // Only the long-lived pool-balance criticals take the slow cadence; the
  // oracle and trading-limit criticals in the same file stay hourly.
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const slowRules = [
    /\bname\s*=\s*"Pool Depletion Risk"/,
    /\bname\s*=\s*"Rebalancer Stale"/,
    /\bname\s*=\s*"No Rebalance on Chain"/,
  ];
  const hourlyRules = [
    /\bname\s*=\s*"Oracle Contract Down"/,
    /\bname\s*=\s*"Oracle Down"/,
    /\bname\s*=\s*"Oracle Liveness Critical"/,
    /\bname\s*=\s*"Trading Limit Tripped"/,
  ];
  for (const namePattern of slowRules) {
    assert(
      /\blocal\.notify_critical_pool_slow\b/.test(
        ruleBlockNamed(fpmmRules, namePattern),
      ),
      `${namePattern} should notify through notify_critical_pool_slow`,
    );
  }
  for (const namePattern of hourlyRules) {
    assert(
      /\blocal\.notify_critical_pool\b/.test(
        ruleBlockNamed(fpmmRules, namePattern),
      ),
      `${namePattern} should stay on the hourly notify_critical_pool route`,
    );
  }
});

// The PromQL behavior is tested with promtool in
// alerts/rules/tests/chain-rebalance-stall.test.mjs. This pins what promtool
// cannot see: how Grafana treats a data gap.
test("a stalled chain stays open through a data gap", () => {
  const rule = ruleBlockNamed(
    stripComments(
      readFileSync(
        path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
        "utf8",
      ),
    ),
    /\bname\s*=\s*"No Rebalance on Chain"/,
  );
  assert(
    /\bno_data_state\s*=\s*"KeepLast"/.test(rule),
    "a data gap must not resolve a stalled chain",
  );
  assert(
    /\bmissing_series_evals_to_resolve\s*=\s*1440\b/.test(rule),
    "a chain that disappears from the data must be held for a day",
  );
  // The promtool test covers the expression; this ties the rule to it.
  assert(
    /\bexpr\s*=\s*local\.chain_rebalance_stall_promql\b/.test(rule) &&
      /\bparams\s*=\s*\[1\],\s*type\s*=\s*"gt"/.test(rule) &&
      /\bfor\s*=\s*"5m"/.test(rule),
    "the rule must fire when the stall ratio passes 1 for 5m",
  );

  // Under KeepLast an empty query freezes the rule, so every query needs a
  // value for every chain, including one with nothing to rebalance.
  const locals = stripComments(
    readFileSync(
      path.resolve(repoRoot, "alerts/rules/chain-rebalance-locals.tf"),
      "utf8",
    ),
  );
  assert(
    /chain_rebalance_stall_promql\s*=\s*format\(\s*"[^"]*\) or on\(chain_id\) \(%s \* 0\)"/.test(
      locals,
    ),
    "the stall ratio must read 0 for a chain with nothing to rebalance",
  );
  assert(
    /\bref_id\s*=\s*"Pools"\s*expr\s*=\s*"[^"]*or on\(chain_id\) \(\$\{local\.chain_rebalance_last_promql\} \* 0\)"/.test(
      locals,
    ),
    "the pool count must read 0 for a chain with nothing to rebalance",
  );
});

test("pool pages deliver through one bundled contact point, never the policy tree", () => {
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const contactPoints = readFileSync(
    path.resolve(repoRoot, "alerts/rules/contact-points.tf"),
    "utf8",
  );
  const policies = stripComments(
    readFileSync(
      path.resolve(repoRoot, "alerts/rules/notification-policies.tf"),
      "utf8",
    ),
  );

  const pageRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Pool Nearly One-Sided"/,
  );
  assert(
    /\bseverity\s*=\s*"page"/.test(pageRule),
    "the one-sided-pool rule should carry the repo's page severity label",
  );
  assert(
    /\blocal\.notify_page_pool\b/.test(pageRule),
    "a page-severity fpmms rule still needs rule-level notification_settings",
  );
  assert(
    [
      ...fpmmRules.matchAll(
        /\bcontact_point\s*=\s*local\.notify_page_pool\.contact_point\b/g,
      ),
    ].length === 1,
    "Pool Nearly One-Sided must remain the sole rule on pool_page while its Slack title reads CommonAnnotations",
  );
  assert(
    contactPoints.includes('eq .Labels.alertname "Pool Nearly One-Sided"'),
    "the resolved-value suppression guard must stay coupled to the one-sided page rule name",
  );
  assert(
    contactPoints.includes(
      "$nonThresholdResolution := and $isResolved $isOneSidedPoolPage",
    ),
    "the shared Slack fallback must stay scoped to the one-sided page rule",
  );

  const stripped = stripComments(contactPoints);
  const [pageRoute] = blocksFor(stripped, "notify_page_pool = ");
  assert(pageRoute, "notify_page_pool local should exist");
  assert(
    /\bcontact_point\s*=\s*grafana_contact_point\.pool_page\.name/.test(
      pageRoute,
    ),
    "pool pages should route to the bundled Splunk + Slack contact point",
  );

  // One contact point carrying both destinations is what makes the page
  // single-delivery: rule-level notification_settings bypass the policy tree,
  // so a second destination has to live inside the same contact point.
  const [pageContactPoint] = blocksFor(
    stripped,
    'resource "grafana_contact_point" "pool_page"',
  );
  assert(pageContactPoint, "grafana_contact_point.pool_page should exist");
  for (const destination of ["slack {", "victorops {"]) {
    assert(
      pageContactPoint.includes(destination),
      `the bundled page contact point should carry a ${destination.replace(" {", "")} destination`,
    );
  }

  // The other half of "cannot double-fire": no policy-tree branch matches the
  // fpmms plane, so nothing can deliver the same page a second time.
  assert(
    !/\bvalue\s*=\s*"fpmms"/.test(policies),
    "the label-routed policy tree must not match service=fpmms — fpmms rules route rule-level, and a matching branch would double-deliver",
  );
});

test("oracle-driven criticals group per incident, not per pool", () => {
  const contactPoints = readFileSync(
    path.resolve(repoRoot, "alerts/rules/contact-points.tf"),
    "utf8",
  );
  const stripped = stripComments(contactPoints);
  const [incidentRoute] = blocksFor(stripped, "notify_critical_incident = ");
  assert(incidentRoute, "notify_critical_incident local should exist");
  assert(
    /\bcontact_point\s*=\s*grafana_contact_point\.slack_critical\.name/.test(
      incidentRoute,
    ),
    "incident-grouped criticals should still route to #alerts-critical",
  );
  assert(
    /\bgroup_by\s*=\s*\[\s*"alertname"\s*,\s*"grafana_folder"\s*,\s*"chain_id"\s*\]/.test(
      incidentRoute,
    ),
    "incident grouping must drop pool_id so one upstream failure sends one message",
  );
  assert(
    /\brepeat_interval\s*=\s*"1h"/.test(incidentRoute),
    "incident grouping changes message count, not the hourly critical repeat",
  );

  // Service-scoped criticals (metrics-bridge) have no pool labels; without
  // `alertname` they would collapse into a single folder-level group.
  const [serviceRoute] = blocksFor(stripped, "notify_critical = ");
  assert(serviceRoute, "notify_critical local should exist");
  assert(
    /\bgroup_by\s*=\s*\[[^\]]*"alertname"/.test(serviceRoute),
    "service-scoped criticals must keep alertname in group_by",
  );

  for (const [relativePath, namePattern] of [
    ["alerts/rules/rules-vp-oracles.tf", /"VirtualPool Oracle Stale \(prod\)"/],
    ["alerts/rules/rules-fpmms.tf", /"Oracle Jump Far Above Swap Fee"/],
  ]) {
    const source = readFileSync(path.resolve(repoRoot, relativePath), "utf8");
    const block = ruleBlockNamed(source, namePattern);
    assert(
      /\bcontact_point\s*=\s*local\.notify_critical_incident\.contact_point/.test(
        block,
      ) && !/\blocal\.notify_critical_pool\b/.test(block),
      `${relativePath} ${namePattern} should notify through notify_critical_incident`,
    );
  }
});

test("CLI recognizes gauges registered by the peg listing module", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-rules-lint-test-"));
  try {
    writeFileSync(
      join(dir, "peg-listing.tf"),
      [
        "locals {",
        '  peg_active_listing_promql = "mento_peg_listing_state{asset=\\"europ-schuman\\",source=\\"bitvavo_eur\\",state=\\"absent\\",policy_version=\\"${local.peg_active_policy_version}\\"}"',
        "}",
        "",
      ].join("\n"),
    );
    const result = runCli({
      env: {
        ALERT_RULES_LINT_RULES_DIR: dir,
        ALERT_RULES_LINT_PEG_POLICY: path.resolve(
          repoRoot,
          "alerts/rules/peg-thresholds.json",
        ),
        ALERT_RULES_LINT_PEG_REGISTRY: path.resolve(
          repoRoot,
          "metrics-bridge/peg-registry.json",
        ),
        ALERT_RULES_LINT_MIN_EXPRESSIONS: "1",
        ALERT_RULES_LINT_MIN_REFERENCED: "1",
      },
    });
    assert(
      result.status === 0,
      `expected exit 0, got ${result.status}: ${result.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI reports parse failures and unknown bridge metrics", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-rules-lint-test-"));
  try {
    writeFileSync(
      join(dir, "broken.tf"),
      [
        'expr = "sum(rate(broken["',
        'labels = { metric = "mento_pool_does_not_exist", bridge_metric = "mento_ntt_bridge_does_not_exist" }',
        "",
      ].join("\n"),
    );
    const result = runCli({
      env: {
        ALERT_RULES_LINT_RULES_DIR: dir,
        ALERT_RULES_LINT_MIN_EXPRESSIONS: "1",
        ALERT_RULES_LINT_MIN_REFERENCED: "1",
      },
    });
    assert(result.status === 1, `expected exit 1, got ${result.status}`);
    assert(
      /broken\.tf/.test(result.stderr),
      `expected parse failure to name file, got: ${result.stderr}`,
    );
    assert(
      /mento_pool_does_not_exist/.test(result.stderr) &&
        /mento_ntt_bridge_does_not_exist/.test(result.stderr),
      `expected unknown metric failure, got: ${result.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge freshness allowance follows the live Alloy scrape cadence", () => {
  const alloy = readFileSync(
    join(repoRoot, "aegis/grafana-agent/config.alloy"),
    "utf8",
  );
  const scrape = extractBlockAt(
    alloy,
    alloy.indexOf('prometheus.scrape "metrics_bridge"'),
  );
  const allowance = readFileSync(
    join(repoRoot, "alerts/rules/bridge-promql.tf"),
    "utf8",
  ).match(/bridge_scrape_allowance_seconds\s*=\s*(\d+)/)?.[1];
  const seconds = scrape.match(/scrape_interval\s*=\s*"(\d+)s"/)?.[1];
  assert(
    seconds !== undefined && seconds === allowance,
    "Prometheus sample allowance must match Metrics Bridge scrape interval",
  );
});

test("bridge rules expose all metric registrations and use existing URL parameters", () => {
  const metrics = readFileSync(
    join(repoRoot, "metrics-bridge/src/bridge/metrics.ts"),
    "utf8",
  );
  assert(
    registeredMetricNames(metrics).length === 8,
    "all eight bridge metric families must be visible to the rule linter",
  );
  const rules = readFileSync(
    join(repoRoot, "alerts/rules/bridge-promql.tf"),
    "utf8",
  );
  const urlState = readFileSync(
    join(
      repoRoot,
      "ui-dashboard/src/app/bridge-flows/_components/use-bridge-flow-url-state.ts",
    ),
    "utf8",
  );
  for (const parameter of ["status", "source", "destination"]) {
    assert(
      rules.includes(`${parameter}=`),
      `bridge rule link must include ${parameter}`,
    );
    assert(
      urlState.includes(`params.get("${parameter}")`),
      `dashboard must consume ${parameter}`,
    );
  }
  assert(
    rules.includes("mento_ntt_bridge_invalid_rows == 0"),
    "unknown data must not resolve a known transfer incident",
  );
});

test("bridge dependencies route exact checks and protected apply eligibility", () => {
  const workflow = (name) =>
    loadYaml(
      readFileSync(join(repoRoot, `.github/workflows/${name}.yml`), "utf8"),
    );
  const ci = workflow("ci");
  const filters = loadYaml(
    ci.jobs.changes.steps.find((step) => step.id === "filter").with.filters,
  );
  const rules = workflow("alerts-rules");
  const dir = mkdtempSync(join(tmpdir(), "bridge-routing-"));
  try {
    for (const [file, rulesExpected, lintExpected] of [
      ["shared-config/bridge-thresholds.json", true, false],
      ["metrics-bridge/src/bridge/metrics.ts", false, true],
      ["shared-config/chains.json", false, false],
    ]) {
      for (const event of ["pull_request", "push"]) {
        assert(
          picomatch(rules.on[event].paths)(file) === rulesExpected,
          `${file}: exact rules ${event} admission`,
        );
      }
      assert(
        picomatch(filters.terraform.flat(Infinity))(file),
        `${file}: coarse Terraform CI admission`,
      );
      assert(
        picomatch(filters.rootScripts.flat(Infinity))(file) === lintExpected,
        `${file}: metric linter admission`,
      );
      const paths = join(dir, "paths.txt");
      writeFileSync(paths, `${file}\n`);
      const result = spawnSync(
        process.execPath,
        [
          join(repoRoot, "scripts/tf-stacks.mjs"),
          "changed",
          "--paths-file",
          paths,
          "--json",
        ],
        { encoding: "utf8" },
      );
      assert(result.status === 0, result.stderr);
      assert(
        JSON.parse(result.stdout).include.some(
          (stack) => stack.id === "alerts-rules",
        ) === rulesExpected,
        `${file}: exact stack ownership`,
      );
    }
    const init = spawnSync("git", ["init", "-q", dir]);
    assert(init.status === 0, "initialize route fixture");
    const git = (...args) => {
      const result = spawnSync(
        "git",
        [
          "-C",
          dir,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          ...args,
        ],
        { encoding: "utf8" },
      );
      assert(result.status === 0, result.stderr);
      return result.stdout.trim();
    };
    git("add", ".");
    git("commit", "-qm", "baseline");
    const detector = rules.jobs.plan.steps.find(
      (step) => step.id === "stack_changes",
    );
    for (const [file, expected] of [
      ["shared-config/bridge-thresholds.json", true],
      ["shared-config/chains.json", false],
    ]) {
      const base = git("rev-parse", "HEAD");
      const target = join(dir, file);
      const parent = spawnSync("mkdir", ["-p", path.dirname(target)]);
      assert(parent.status === 0, "create fixture directory");
      writeFileSync(target, "{}\n");
      git("add", file);
      git("commit", "-qm", "change");
      const output = join(dir, "output");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-c", detector.run], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "push",
          BASE_SHA: base,
          HEAD_SHA: git("rev-parse", "HEAD"),
          STACK_PATH: "alerts/rules",
          GITHUB_OUTPUT: output,
        },
      });
      assert(result.status === 0, result.stderr);
      assert(
        readFileSync(output, "utf8").trim() === `stack-changed=${expected}`,
        `${file}: protected apply change detector`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message template cap counts resources and fails only above the budget", () => {
  const twoTemplates = stripComments(`
resource "grafana_message_template" "a" {
  name = "A"
}
# resource "grafana_message_template" "commented_out" {}
  resource "grafana_message_template" "b" {
  name = "B"
}
resource "grafana_contact_point" "not_a_template" {}
`);
  assert(
    countMessageTemplates(twoTemplates) === 2,
    "expected two template resources, ignoring the commented one and other types",
  );
  assert(
    MESSAGE_TEMPLATE_BUDGET === 25 && GRAFANA_MESSAGE_TEMPLATE_CAP === 30,
    "the budget keeps five slots below the Grafana Cloud cap",
  );
  assert(
    messageTemplateCapFailures(MESSAGE_TEMPLATE_BUDGET).length === 0,
    "a stack exactly at the budget must pass",
  );
  const failures = messageTemplateCapFailures(MESSAGE_TEMPLATE_BUDGET + 1);
  assert(failures.length === 1, "one template over the budget must fail");
  assert(
    /message template cap/.test(failures[0]) &&
      /budget of 25/.test(failures[0]) &&
      /beyond 30/.test(failures[0]) &&
      /two define blocks/.test(failures[0]),
    "the failure must name the budget, the cap, and the remedy",
  );
});

test("the committed alert rules stack stays within the message template budget", () => {
  const { status, stdout } = runCli();
  assert(status === 0, "the linter must pass on the committed stack");
  const match = /(\d+)\/(\d+) message templates/.exec(stdout);
  assert(match !== null, "the linter summary must report the template count");
  assert(
    Number(match[1]) <= Number(match[2]),
    "the committed stack must stay within the message template budget",
  );
});

test("an open deviation breach posts once a day and survives short data gaps", () => {
  const fpmmRules = readFileSync(
    path.resolve(repoRoot, "alerts/rules/rules-fpmms.tf"),
    "utf8",
  );
  const contactPoints = stripComments(
    readFileSync(
      path.resolve(repoRoot, "alerts/rules/contact-points.tf"),
      "utf8",
    ),
  );

  const [deviationRoute] = blocksFor(
    contactPoints,
    "notify_warning_pools_deviation = ",
  );
  const [poolsRoute] = blocksFor(contactPoints, "notify_warning_pools_pool = ");
  assert(deviationRoute, "notify_warning_pools_deviation local should exist");
  assert(poolsRoute, "notify_warning_pools_pool local should exist");
  assert(
    /\brepeat_interval\s*=\s*"1d"/.test(deviationRoute),
    "an open deviation breach should use Grafana’s canonical daily interval (1d)",
  );
  assert(
    /\brepeat_interval\s*=\s*"4h"/.test(poolsRoute),
    "the shared pools route keeps its 4h repeat for rebalancer and trading-limit warnings",
  );

  for (const name of ["Deviation Breach", "Deviation Breach (anchored)"]) {
    const rule = ruleBlockNamed(
      fpmmRules,
      new RegExp(`\\bname\\s*=\\s*"${name.replace(/[()]/g, "\\$&")}"`),
    );
    assert(rule, `rules-fpmms.tf should carry ${name}`);
    assert(
      /\blocal\.notify_warning_pools_deviation\.repeat_interval\b/.test(rule) &&
        !/\blocal\.notify_warning_pools_pool\b/.test(rule),
      `${name} should route through the daily deviation notifier`,
    );
  }

  const ratioRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Deviation Breach"/,
  );
  assert(
    /^(?![ \t]*#).*\bkeep_firing_for\s*=\s*"30m"/m.test(ratioRule),
    "Deviation Breach should hold an open breach across a short gap in the ratio series",
  );
  assert(
    /\bmissing_series_evals_to_resolve\s*=\s*30\b/.test(ratioRule),
    "a vanished ratio series bypasses keep_firing_for, so the missing-series counter must hold the same 30m",
  );

  const anchoredRule = ruleBlockNamed(
    fpmmRules,
    /\bname\s*=\s*"Deviation Breach \(anchored\)"/,
  );
  assert(
    /^(?![ \t]*#).*\bfor\s*=\s*"45m"/m.test(anchoredRule),
    "the anchored fallback must wait out the 30m hold plus its 15m dwell, or a held breach that loses its ratio series posts twice",
  );
  assert(
    /\bresolved_summary\s*=\s*local\.deviation_warning_resolved_summary_annotation\b/.test(
      ratioRule,
    ),
    "Deviation Breach should explain a drop under the alert line on resolve",
  );
});

if (failed > 0) {
  process.stderr.write(`${failed} failed, ${passed} passed.\n`);
  process.exit(1);
}

process.stdout.write(`${passed} tests passed.\n`);
