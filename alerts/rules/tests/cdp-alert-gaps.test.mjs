import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const rules = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const promtool = process.env.PROMTOOL ?? "promtool";

// Query, `for` and threshold as shipped in rules-cdps.tf.
function shippedRule(name) {
  const source = readFileSync(join(rules, "rules-cdps.tf"), "utf8");
  const start = source.indexOf(`name           = "${name}"`);
  assert(start > 0, `${name} should exist`);
  const block = source.slice(start, source.indexOf("\n  rule {", start));
  return {
    expr: JSON.parse(block.match(/\bexpr\s*=\s*("[^\n]*")\n/)[1]),
    wait: block.match(/\bfor\s*=\s*"([^"]+)"/)[1],
    threshold: block
      .match(/params = \[([\d.]+)\], type = "(lt|gt)"/)
      .slice(1)
      .reverse()
      .join(" ")
      .replace("lt", "<")
      .replace("gt", ">"),
  };
}

const STEP = 30;
const END = 60 * 60;
const LABELS = '{symbol="GBPm"}';
const at = (minutes) => minutes * 60;
const within = (seconds, spans) =>
  spans.some(([from, to]) => seconds >= at(from) && seconds < at(to));

// Samples every 30s. `noScrape` and `noPoll` are spans of minutes [from, to):
// without a scrape every series is gone, without a successful poll the gauges
// keep their last value and only the success marker stops.
function gauges({ loaded, noScrape = [], noPoll = [] }) {
  const columns = { loaded: [], marker: [] };
  let marker = 0;
  for (let t = 0; t <= END; t += STEP) {
    if (!within(t, noPoll)) marker = t;
    const gone = within(t, noScrape);
    columns.loaded.push(gone ? "stale" : loaded(t / 60));
    columns.marker.push(gone ? "stale" : marker);
  }
  return [
    {
      series: `mento_cdp_system_params_loaded${LABELS}`,
      values: columns.loaded.join(" "),
    },
    {
      series: "mento_cdp_last_successful_poll",
      values: columns.marker.join(" "),
    },
  ];
}

function runPromtool(tests, groups) {
  const directory = mkdtempSync(join(tmpdir(), "cdp-gaps-"));
  try {
    writeFileSync(join(directory, "rules.json"), JSON.stringify({ groups }));
    const fixture = join(directory, "rules.test.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        rule_files: ["rules.json"],
        evaluation_interval: "1m",
        tests,
      }),
    );
    execFileSync(promtool, ["test", "rules", fixture], {
      encoding: "utf8",
      timeout: 120_000,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("CDP System Parameters Not Loaded bridges a short gap and no more", () => {
  const { expr, wait, threshold } = shippedRule(
    "CDP System Parameters Not Loaded",
  );
  const alert = "SystemParams";
  const never = () => 0;
  const scenario = (name, input, expected) => ({
    name,
    interval: `${STEP}s`,
    input_series: gauges(input),
    alert_rule_test: Object.entries(expected).map(([minute, firing]) => ({
      eval_time: `${minute}m`,
      alertname: alert,
      exp_alerts: firing ? [{ exp_labels: { symbol: "GBPm" } }] : [],
    })),
  });
  runPromtool(
    [
      scenario(
        "without a gap it fires after its wait",
        { loaded: never },
        { 9: false, 10: true },
      ),
      scenario(
        "five evaluations without a fresh poll do not restart the wait",
        { loaded: never, noPoll: [[3.5, 10]] },
        { 9: false, 10: true },
      ),
      scenario(
        "a bridge restart does not restart the wait",
        { loaded: never, noScrape: [[4, 6]] },
        { 9: false, 10: true },
      ),
      scenario(
        "a bridge restart does not close a firing alert",
        { loaded: never, noScrape: [[15, 17]] },
        { 14: true, 15: true, 16: true, 17: true },
      ),
      scenario(
        "a brief report before a long outage never fires",
        { loaded: never, noPoll: [[2, 40]] },
        { 8: false, 10: false, 15: false, 40: false },
      ),
      scenario(
        "a long outage closes a firing alert",
        { loaded: never, noPoll: [[12.5, 40]] },
        { 18: true, 20: false },
      ),
      scenario(
        "loaded parameters close the alert at once",
        { loaded: (minute) => (minute < 12 ? 0 : 1) },
        { 11: true, 12: false },
      ),
      scenario(
        "parameters loaded during a gap do not fire afterwards",
        { loaded: (minute) => (minute < 6 ? 0 : 1), noScrape: [[4, 6]] },
        { 5: false, 6: false, 10: false, 14: false },
      ),
    ],
    [
      {
        name: "cdps",
        rules: [{ alert, expr: `(${expr}) ${threshold}`, for: wait }],
      },
    ],
  );
});

test("CDP event queries bridge a short gap with their own window", () => {
  const events = {
    "CDP Liquidations Detected": "mento_cdp_liquidation_total",
    "CDP User Redemptions Detected": "mento_cdp_user_redemption_total",
    "CDP Redemption Shortfall Subsidized": "mento_cdp_shortfall_subsidy_total",
  };
  const tests = Object.entries(events).map(([name, metric]) => ({
    name,
    interval: "1m",
    // One event at minute 20, a gap from minute 30 to 35, then data again until
    // minute 60 and an outage for the rest.
    input_series: [
      {
        series: `${metric}${LABELS}`,
        values: "0x19 1x9 stale _x4 1x25 stale _x600",
      },
    ],
    promql_expr_test: [
      ["32m", 1],
      ["34m", 1],
      ["75m", 1],
      ["10h", 0],
    ].map(([eval_time, samples]) => ({
      expr: `count(${shippedRule(name).expr} ${shippedRule(name).threshold})`,
      eval_time,
      exp_samples: samples ? [{ labels: "{}", value: samples }] : [],
    })),
  }));
  runPromtool(tests, []);
});
