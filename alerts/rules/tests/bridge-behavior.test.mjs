import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
// CI installs promtool for this file only, so the other promtool tests run from
// here too.
import "./breach-marker-ratio.test.mjs";
import "./cdp-alert-gaps.test.mjs";
import "./chain-rebalance-stall.test.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const promtool = process.env.PROMTOOL ?? "promtool";

function heredocLocal(source, name) {
  const match = source.match(
    new RegExp(`\\b${name}\\s*=\\s*<<-EOT\\n([\\s\\S]*?)\\n\\s*EOT`),
  );
  if (!match) throw new Error(`${name} heredoc should exist`);
  return match[1];
}

// Body of one `grafana_message_template` resource's heredoc. The message
// templates live in their own files, so this selects by resource name rather
// than by the local name `heredocLocal` uses.
function messageTemplate(source, resource) {
  const match = source.match(
    new RegExp(
      `resource "grafana_message_template" "${resource}" \\{[\\s\\S]*?template\\s*=\\s*<<-EOT\\n([\\s\\S]*?)\\n\\s*EOT`,
    ),
  );
  if (!match) throw new Error(`${resource} template should exist`);
  return match[1];
}

function poolPageSlackTitle(source) {
  const match = source.match(
    /resource "grafana_contact_point" "pool_page" \{[\s\S]*?\n\s*title\s*=\s*"((?:\\.|[^"])*)"/,
  );
  if (!match) throw new Error("pool_page Slack title should exist");
  return JSON.parse(`"${match[1]}"`);
}

function command(binary, args, options = {}) {
  return execFileSync(binary, args, {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
}

function evaluateContract(directory, thresholdOverrides = {}) {
  const module = join(directory, "alerts/rules");
  mkdirSync(module, { recursive: true });
  mkdirSync(join(directory, "shared-config"));
  copyFileSync(
    join(repo, "alerts/rules/bridge-promql.tf"),
    join(module, "bridge-promql.tf"),
  );
  copyFileSync(
    join(repo, "shared-config/bridge-thresholds.json"),
    join(directory, "shared-config/bridge-thresholds.json"),
  );
  const thresholdPath = join(directory, "shared-config/bridge-thresholds.json");
  const thresholds = JSON.parse(readFileSync(thresholdPath, "utf8"));
  writeFileSync(
    thresholdPath,
    JSON.stringify({ ...thresholds, ...thresholdOverrides }),
  );
  // This module has only the exact rule locals and shared JSON. It has no
  // providers, backend, resources or production inputs. Never plan the live root.
  const env = { ...process.env, TF_DATA_DIR: join(directory, ".terraform") };
  for (const key of Object.keys(env))
    if (key.startsWith("TF_CLI_ARGS")) delete env[key];
  command(
    "terraform",
    [`-chdir=${module}`, "init", "-backend=false", "-input=false"],
    { env },
  );
  const encoded = command("terraform", [`-chdir=${module}`, "console"], {
    env,
    input:
      "jsonencode({rules=local.bridge_rule_definitions,unavailable=local.bridge_unavailable_promql,invalid=local.bridge_invalid_promql,title=local.bridge_notification_title,body=local.bridge_notification_body})\n",
  });
  return JSON.parse(JSON.parse(encoded));
}

// The refiller Slack side-bar color (relayer-balance-locals.tf
// `oracle_relayer_slack_color`) is generated from `local.refiller_balance_rules`
// at plan time, so a raw-source regex extraction (like `heredocLocal` above)
// would only capture the unexpanded `format()`/`join()` call, not the real
// alertnames. Evaluate it for real instead, in a locals-only module: just
// `protocol-routing-locals.tf` (for `local.chains`) and
// `relayer-balance-locals.tf` (the color template and refiller rules). No
// providers, backend, resources or production inputs — never plan the live
// root. `reserve_floor_rules` is a cross-file reference from
// rules-reserve-balances.tf that the color template never reads; stub it so
// this module stays self-contained instead of pulling in that resource file.
function evaluateOracleRelayerColorContract() {
  const directory = mkdtempSync(join(tmpdir(), "oracle-relayer-color-"));
  try {
    const module = join(directory, "alerts/rules");
    mkdirSync(module, { recursive: true });
    for (const file of [
      "protocol-routing-locals.tf",
      "relayer-balance-locals.tf",
    ])
      copyFileSync(join(repo, "alerts/rules", file), join(module, file));
    writeFileSync(
      join(module, "stub-reserve-floor-rules.tf"),
      "locals {\n  reserve_floor_rules = {}\n}\n",
    );
    const env = { ...process.env, TF_DATA_DIR: join(directory, ".terraform") };
    for (const key of Object.keys(env))
      if (key.startsWith("TF_CLI_ARGS")) delete env[key];
    command(
      "terraform",
      [`-chdir=${module}`, "init", "-backend=false", "-input=false"],
      { env },
    );
    const encoded = command("terraform", [`-chdir=${module}`, "console"], {
      env,
      input:
        'jsonencode({color=local.oracle_relayer_slack_color,early_warning=local.refiller_balance_rules["celo"].name,urgent=local.refiller_urgent_rules["celo"].name})\n',
    });
    return JSON.parse(JSON.parse(encoded));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function scenarios(contract) {
  const tests = [];
  const names = [
    "observation_error",
    "last_success_timestamp_seconds",
    "freshness_limit_seconds",
    "invalid_rows",
    "transfers",
    "stuck_transfers",
    "oldest_state_age_seconds",
    "warning_threshold_seconds",
  ];
  const routeMetrics = new Set([
    "transfers",
    "stuck_transfers",
    "oldest_state_age_seconds",
  ]);
  function scenario(name, status, age, stuck, warning, page, options = {}) {
    const {
      last = 1000,
      error = 0,
      invalid = 0,
      missing = [],
      unavailable = 0,
      thresholdValues = {},
      missingThresholds = [],
      replicas = [],
    } = options;
    const values = [error, last, 45, invalid, 3, stuck, age];
    const route = `source_chain="137",destination_chain="143",token="USDm",status="${status}",job="metrics-bridge",instance="local"`;
    const labels = `{destination_chain="143", source_chain="137", status="${status}", token="USDm"}`;
    const regular = names.flatMap((metric, index) =>
      missing.includes(metric) || metric === "warning_threshold_seconds"
        ? []
        : [
            {
              series: `mento_ntt_bridge_${metric}{${routeMetrics.has(metric) ? route : 'job="metrics-bridge",instance="local"'}}`,
              values: `${values[index]}+0x1000`,
            },
          ],
    );
    const policy = Object.fromEntries(
      Object.values(contract.rules)
        .filter((rule) => rule.severity === "page")
        .map((rule) => [rule.status, rule.threshold]),
    );
    const policySeries = (instance, job, overrides, omitted) =>
      missing.includes("warning_threshold_seconds")
        ? []
        : Object.entries({ ...policy, ...overrides }).flatMap(
            ([status, seconds]) =>
              omitted.includes(status)
                ? []
                : [
                    {
                      series: `mento_ntt_bridge_warning_threshold_seconds{status="${status}",job="${job}",instance="${instance}"}`,
                      values: `${seconds}+0x1000`,
                    },
                  ],
          );
    const input_series = [
      ...regular,
      ...policySeries(
        "local",
        "metrics-bridge",
        thresholdValues,
        missingThresholds,
      ),
      ...replicas.flatMap(
        ({
          instance,
          job = "metrics-bridge",
          thresholds = {},
          missing = [],
        }) => [
          ...regular.map((sample) => ({
            ...sample,
            series: sample.series
              .replace('instance="local"', `instance="${instance}"`)
              .replace('job="metrics-bridge"', `job="${job}"`),
          })),
          ...policySeries(instance, job, thresholds, missing),
        ],
      ),
    ];
    const promql_expr_test = [
      ["warning", warning],
      ["page", page],
    ].map(([severity, value]) => ({
      expr: contract.rules[`${status}-${severity}`].eligible_expr,
      eval_time: "1000s",
      exp_samples: value === null ? [] : [{ labels, value }],
    }));
    promql_expr_test.push({
      expr: `(${contract.unavailable}) > bool 0`,
      eval_time: "1000s",
      exp_samples: [{ labels: "{}", value: unavailable }],
    });
    promql_expr_test.push({
      expr: contract.invalid,
      eval_time: "1000s",
      exp_samples: [
        {
          labels: "{}",
          value: !error && last > 0 && 1000 - last <= 75 ? invalid : 0,
        },
      ],
    });
    tests.push({ name, interval: "1s", input_series, promql_expr_test });
  }
  for (const status of ["PENDING", "SENT", "ATTESTED", "QUEUED_INBOUND"]) {
    const threshold = contract.rules[`${status}-page`].threshold;
    for (const [name, age, stuck, warning, page] of [
      ["boundary", threshold, 0, 0, 0],
      ["threshold-plus-one", threshold + 1, 1, 1, 0],
      ["two-stuck", threshold + 1, 2, 1, 0],
      ["three-stuck", threshold + 1, 3, 0, 1],
      ["below-double", 2 * threshold - 1, 1, 1, 0],
      ["double", 2 * threshold, 1, 0, 1],
      ["three-healthy", 10, 0, 0, 0],
    ])
      scenario(`${status}-${name}`, status, age, stuck, warning, page);
  }
  const sentThreshold = contract.rules["SENT-page"].threshold;
  scenario("fresh-exact75", "SENT", sentThreshold + 1, 1, 1, 0, { last: 925 });
  scenario("stale76", "SENT", sentThreshold + 1, 1, null, null, {
    last: 924,
    unavailable: 1,
  });
  scenario("query-failure", "SENT", sentThreshold + 1, 1, null, null, {
    error: 1,
    unavailable: 1,
  });
  scenario("unknown-data-holds-transfer", "SENT", 0, 0, null, null, {
    invalid: 1,
  });
  scenario("successful-empty-clears", "SENT", 0, 0, 0, 0);
  scenario("never-observed", "SENT", 0, 0, null, null, {
    last: 0,
    error: 1,
    missing: [
      "transfers",
      "stuck_transfers",
      "oldest_state_age_seconds",
      "invalid_rows",
    ],
    unavailable: 1,
  });
  for (const metric of names)
    scenario(`missing-${metric}`, "SENT", sentThreshold + 1, 1, null, null, {
      missing: [metric],
      unavailable: 1,
    });
  for (const factor of [0.5, 2])
    scenario(`threshold-rollout-${factor}`, "SENT", 4000, 2, null, null, {
      thresholdValues: { SENT: sentThreshold * factor },
      unavailable: 1,
    });
  for (const status of ["PENDING", "SENT", "ATTESTED", "QUEUED_INBOUND"])
    scenario(
      `missing-threshold-${status}`,
      "SENT",
      sentThreshold + 1,
      1,
      null,
      null,
      {
        missingThresholds: [status],
        unavailable: 1,
      },
    );
  scenario("extra-threshold-status", "SENT", sentThreshold + 1, 1, null, null, {
    thresholdValues: { UNKNOWN: 1 },
    unavailable: 1,
  });
  for (const replica of [
    { instance: "other" },
    { instance: "local", job: "other" },
  ])
    scenario(
      `mixed-replica-${replica.instance}-${replica.job}`,
      "SENT",
      sentThreshold + 1,
      1,
      null,
      null,
      {
        replicas: [{ ...replica, thresholds: { SENT: sentThreshold / 2 } }],
        unavailable: 1,
      },
    );
  scenario(
    "thresholds-split-across-replicas",
    "SENT",
    sentThreshold + 1,
    1,
    null,
    null,
    {
      missingThresholds: ["PENDING", "SENT"],
      replicas: [
        { instance: "other", missing: ["ATTESTED", "QUEUED_INBOUND"] },
      ],
      unavailable: 1,
    },
  );
  scenario(
    "legacy-replica-missing-handshake",
    "SENT",
    sentThreshold + 1,
    1,
    null,
    null,
    {
      replicas: [
        {
          instance: "other",
          missing: ["PENDING", "SENT", "ATTESTED", "QUEUED_INBOUND"],
        },
      ],
      unavailable: 1,
    },
  );
  scenario(
    "matching-replicas-resume-page",
    "SENT",
    sentThreshold * 2,
    2,
    0,
    1,
    {
      replicas: [{ instance: "other" }],
    },
  );
  scenario(
    "matching-policy-resume-warning",
    "SENT",
    sentThreshold + 1,
    2,
    1,
    0,
  );
  scenario("matching-policy-empty-recovery", "SENT", 0, 0, 0, 0);
  return tests;
}

test(
  "exact Terraform bridge expressions and notifications preserve alert behavior",
  { timeout: 180_000 },
  () => {
    command(promtool, ["--version"]); // Required: absence is a failure, never a silent skip.
    const directory = mkdtempSync(join(tmpdir(), "bridge-rule-behavior-"));
    try {
      const contract = evaluateContract(directory);
      const updatedDirectory = join(directory, "updated-policy");
      mkdirSync(updatedDirectory);
      const updated = evaluateContract(updatedDirectory, { SENT: 1800 });
      const tests = [...scenarios(contract), ...scenarios(updated)];
      const fixture = join(directory, "rules.test.json");
      writeFileSync(
        fixture,
        JSON.stringify({ evaluation_interval: "1s", tests }),
      );
      command(promtool, ["test", "rules", fixture]);
      const templates = join(directory, "templates.json");
      const contactPoints = readFileSync(
        join(repo, "alerts/rules/contact-points.tf"),
        "utf8",
      );
      contract.pool_slack = heredocLocal(contactPoints, "slack_body_template");
      contract.pool_victorops = heredocLocal(
        contactPoints,
        "victorops_pool_page_message",
      );
      contract.pool_slack_title = poolPageSlackTitle(contactPoints);
      const slackTemplates = readFileSync(
        join(repo, "alerts/rules/message-templates-slack.tf"),
        "utf8",
      );
      const victoropsTemplates = readFileSync(
        join(repo, "alerts/rules/message-templates-victorops.tf"),
        "utf8",
      );
      contract.trading_limits_slack = messageTemplate(
        slackTemplates,
        "slack_trading_limits_alert_message",
      );
      contract.trading_limits_victorops = messageTemplate(
        victoropsTemplates,
        "victorops_trading_limits_alert_message",
      );
      contract.aegis_slack = messageTemplate(
        slackTemplates,
        "slack_aegis_service_alert_message",
      );
      contract.aegis_victorops = messageTemplate(
        victoropsTemplates,
        "victorops_aegis_service_alert_message",
      );
      contract.reserve_slack = messageTemplate(
        slackTemplates,
        "slack_reserve_balance_alert_message",
      );
      contract.reserve_victorops = messageTemplate(
        victoropsTemplates,
        "victorops_reserve_balance_alert_message",
      );
      const pegTemplates = readFileSync(
        join(repo, "alerts/rules/peg-message-templates.tf"),
        "utf8",
      );
      for (const [key, source, resource] of [
        [
          "stale_price_slack",
          slackTemplates,
          "slack_oracle_stale_price_alert_message",
        ],
        [
          "stale_price_victorops",
          victoropsTemplates,
          "victorops_oracle_stale_price_alert_message",
        ],
        [
          "relayer_slack",
          slackTemplates,
          "slack_oracle_relayer_low_balance_alert_message",
        ],
        [
          "relayer_victorops",
          victoropsTemplates,
          "victorops_oracle_relayer_low_balance_alert_message",
        ],
        [
          "refiller_slack",
          slackTemplates,
          "slack_relayer_refiller_low_balance_alert_message",
        ],
        [
          "trading_mode_slack",
          slackTemplates,
          "slack_trading_mode_alert_message",
        ],
        [
          "trading_mode_victorops",
          victoropsTemplates,
          "victorops_trading_mode_alert_message",
        ],
        ["peg_slack", pegTemplates, "peg_slack_message"],
        ["peg_victorops", pegTemplates, "peg_victorops_message"],
      ])
        contract[key] = messageTemplate(source, resource);
      const oracleColor = evaluateOracleRelayerColorContract();
      contract.oracle_relayer_color = oracleColor.color;
      contract.oracle_relayer_color_early_warning_name =
        oracleColor.early_warning;
      contract.oracle_relayer_color_urgent_name = oracleColor.urgent;
      writeFileSync(templates, JSON.stringify(contract));
      command(
        "go",
        [
          "test",
          join(repo, "alerts/rules/tests/bridge-notification_test.go"),
          join(repo, "alerts/rules/tests/pool-notification_test.go"),
          join(repo, "alerts/rules/tests/reserve-notification_test.go"),
          join(repo, "alerts/rules/tests/state-reason-notification_test.go"),
          join(repo, "alerts/rules/tests/trading-limit-notification_test.go"),
          join(repo, "alerts/rules/tests/refiller-color-notification_test.go"),
        ],
        {
          env: {
            ...process.env,
            GOTOOLCHAIN: "local",
            BRIDGE_TEMPLATE_FIXTURE: templates,
          },
        },
      );
      process.stdout.write(
        `${tests.length} scenarios / ${tests.reduce((count, entry) => count + entry.promql_expr_test.length, 0)} exact-expression assertions passed\n`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

// The `pool_url` annotation is rendered from an Aegis label, and Aegis derives
// that label name from the ABI input name in `aegis/config.yaml`
// (`acc[`${name}Value`]` in aegis/src/metric.ts). Renaming the ABI parameter
// would leave every alert link pointing at `/limit/` with no id and break no
// other check, so pin the two together here.
test("every trading-limit rule links the pool with the label Aegis emits", () => {
  const aegisConfig = readFileSync(join(repo, "aegis/config.yaml"), "utf8");
  const signature = aegisConfig.match(
    /Broker\.tradingLimitsState\(bytes32 (\w+)\)/,
  );
  if (!signature)
    throw new Error("Broker.tradingLimitsState source should exist");
  const expected = `https://monitoring.mento.org/limit/{{ $labels.${signature[1]}Value }}`;

  const rules = readFileSync(
    join(repo, "alerts/rules/rules-trading-limits.tf"),
    "utf8",
  );
  const annotations = [...rules.matchAll(/^\s*pool_url\s*=\s*"(.*)"$/gm)].map(
    (match) => match[1],
  );
  assert.equal(annotations.length, 3, "L0, L1 and LG each carry a pool_url");
  for (const annotation of annotations) assert.equal(annotation, expected);
});
