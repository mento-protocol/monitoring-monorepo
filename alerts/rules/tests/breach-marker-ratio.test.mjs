import test from "node:test";
import {
  renderShipped,
  ruleExpression,
  runPromtool,
} from "./shipped-promql.mjs";

// The indexer can leave a breach marker open after the pool is back in range.
// Both rebalancer rules must then stay quiet, and must still fire when the pool
// really is out of range or when its deviation is unknown.

const STEP_MINUTES = 5;
// Hours count from Tuesday 1970-01-06 00:00 UTC, after the Monday the
// trading-week formula is anchored on. Friday 21:00 is hour 93.
const START = 120;
const END = 60;
const POOL =
  '{chain_id="42220",chain_name="celo",pool_id="42220-0x1",pair="USDC/USDm"}';

// Breach marker open from hour 1 on, last rebalance at hour 0. `ratio` gives the
// deviation ratio for an hour, or null for a missing sample. The Celo limit of
// 24h is reached at hour 25, for both rules.
function gauges(ratio) {
  const steps = ((START + END) * 60) / STEP_MINUTES;
  const column = (value) =>
    Array.from({ length: steps + 1 }, (_, index) =>
      value((index * STEP_MINUTES) / 60 - START),
    ).join(" ");
  const opened = (START + 1) * 3600;
  return [
    {
      series: `mento_pool_deviation_breach_start${POOL}`,
      values: column((hour) => (hour < 1 ? 0 : opened)),
    },
    {
      series: `mento_pool_last_rebalanced_at${POOL}`,
      values: column(() => START * 3600),
    },
    {
      series: `mento_pool_deviation_ratio${POOL}`,
      values: column((hour) => ratio(hour) ?? "stale"),
    },
  ];
}

const between = (hour, from, to) => hour >= from && hour < to;

test("an open breach marker counts only while the deviation confirms it", () => {
  const { stale, stall } = renderShipped({
    stale: ruleExpression("rules-fpmms.tf", "Rebalancer Stale", "A"),
    stall: "local.chain_rebalance_stall_promql",
  });
  // [hour, does the pool count]
  const scenarios = [
    [
      "a marker left open by a pool back in range never fires",
      (hour) => (hour < 19 ? 1.2 : 0.03),
      [
        [25.5, false],
        [60, false],
      ],
    ],
    [
      "a real breach fires as soon as its day is over",
      () => 1.2,
      [
        [25, false],
        [25.25, true],
        [60, true],
      ],
    ],
    [
      "a pool on the 1% line is in range, one just past it is not",
      (hour) => (hour < 40 ? 1.01 : 1.0101),
      [
        [39, false],
        [40, true],
      ],
    ],
    [
      "a dip shorter than an hour changes nothing",
      (hour) => (between(hour, 24.75, 25.5) ? 0.99 : 1.2),
      [
        [25.25, true],
        [25.5, true],
      ],
    ],
    [
      "a pool back in range stops counting after an hour",
      (hour) => (hour < 40 ? 1.2 : 0.5),
      [
        [40.5, true],
        [41.25, false],
      ],
    ],
    [
      "a breach whose deviation was never published still fires",
      () => null,
      [
        [25, false],
        [25.25, true],
      ],
    ],
    [
      "a breach whose deviation disappears keeps firing",
      (hour) => (hour < 30 ? 1.2 : null),
      [
        [30.25, true],
        [32, true],
        [60, true],
      ],
    ],
    [
      "a low deviation silences for an hour after it disappears, no longer",
      (hour) => (hour < 40 ? 0.5 : null),
      [
        [40.5, false],
        [41.25, true],
      ],
    ],
  ];
  runPromtool({
    evaluation_interval: "5m",
    tests: scenarios.map(([name, ratio, expected]) => ({
      name,
      interval: `${STEP_MINUTES}m`,
      input_series: gauges(ratio),
      promql_expr_test: expected.flatMap(([hour, counts]) => [
        // Both queries must return 0, not nothing, when the pool does not
        // count: the rules use `KeepLast`, which would freeze an open alert.
        {
          expr: `(${stale}) > bool 0`,
          eval_time: `${(START + hour) * 60}m`,
          exp_samples: [{ labels: POOL, value: counts ? 1 : 0 }],
        },
        {
          expr: `(${stall}) > bool 1`,
          eval_time: `${(START + hour) * 60}m`,
          exp_samples: [
            {
              labels: '{chain_id="42220",chain_name="celo"}',
              value: counts ? 1 : 0,
            },
          ],
        },
      ]),
    })),
  });
});
