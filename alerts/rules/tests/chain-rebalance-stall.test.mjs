import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const rules = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const promtool = process.env.PROMTOOL ?? "promtool";

function command(binary, args, options = {}) {
  return execFileSync(binary, args, {
    encoding: "utf8",
    timeout: 120_000,
    ...options,
  });
}

// Renders the shipped expression in a locals-only module: no providers,
// backend, resources or production inputs. Never plan the live root.
function renderStallExpression(directory) {
  const main = readFileSync(join(rules, "main.tf"), "utf8");
  const pegged = main.match(
    /^ {2}usd_pegged_symbols_regex_part\s*=[\s\S]*?^ {2}usd_pegged_pair_regex = format\([\s\S]*?^ {2}\)$/m,
  );
  if (!pegged) throw new Error("usd_pegged_pair_regex should exist in main.tf");
  writeFileSync(join(directory, "main.tf"), `locals {\n${pegged[0]}\n}\n`);
  copyFileSync(
    join(rules, "chain-rebalance-locals.tf"),
    join(directory, "chain-rebalance-locals.tf"),
  );
  const env = { ...process.env, TF_DATA_DIR: join(directory, ".terraform") };
  for (const key of Object.keys(env))
    if (key.startsWith("TF_CLI_ARGS")) delete env[key];
  const chdir = `-chdir=${directory}`;
  command("terraform", [chdir, "init", "-backend=false", "-input=false"], {
    env,
  });
  return JSON.parse(
    JSON.parse(
      command("terraform", [chdir, "console"], {
        env,
        input: "jsonencode(local.chain_rebalance_stall_promql)\n",
      }),
    ),
  );
}

const HOUR = 3600;
// Scenario hours count from Thursday 1970-01-08 00:00 UTC, one week after the
// epoch where promtool starts: the trading-week formula is anchored on Monday
// 1970-01-05 and does not hold before it. Friday 21:00 is hour 45, the FX
// weekend ends Monday 00:00 at hour 96.
const START = 168;
const CHAINS = { celo: "42220", monad: "143", polygon: "137", newchain: "999" };

// A pool as steps of [from hour, breach start hour or 0, last rebalance hour].
function series(chain, pair, steps, endHour) {
  const labels = `{chain_id="${CHAINS[chain]}",chain_name="${chain}",pool_id="${chain}-${pair}",pair="${pair}"}`;
  // 0 keeps its meaning in both gauges: not in breach, never rebalanced.
  const timestamp = (hour) => (hour === 0 ? 0 : (START + hour) * HOUR);
  const values = (column) =>
    Array.from({ length: START + endHour + 1 }, (_, index) => {
      const step = steps
        .filter(([from]) => from <= Math.max(0, index - START))
        .at(-1);
      return timestamp(step[column]);
    }).join(" ");
  return [
    {
      series: `mento_pool_deviation_breach_start${labels}`,
      values: values(1),
    },
    { series: `mento_pool_last_rebalanced_at${labels}`, values: values(2) },
  ];
}

test("one chain-wide alert per stalled chain, and only then", () => {
  const directory = mkdtempSync(join(tmpdir(), "chain-rebalance-"));
  try {
    const expression = renderStallExpression(directory);
    const scenario = (name, pools, expected) => {
      const endHour = Math.max(...expected.map(([hour]) => hour)) + 1;
      return {
        name,
        interval: "1h",
        input_series: pools.flatMap(([chain, pair, steps]) =>
          series(chain, pair, steps, endHour),
        ),
        promql_expr_test: expected.map(([hour, samples]) => ({
          expr: `round(${expression}, 0.0001)`,
          eval_time: `${START + hour}h`,
          exp_samples: Object.entries(samples).map(([chain, value]) => ({
            labels: `{chain_id="${CHAINS[chain]}",chain_name="${chain}"}`,
            value,
          })),
        })),
      };
    };
    const tests = [
      scenario(
        "a chain in range reads 0 however long it is idle",
        [["celo", "USDC/USDm", [[0, 0, 1]]]],
        [[200, { celo: 0 }]],
      ),
      scenario(
        "the longest-waiting pool decides, once per chain",
        [
          ["celo", "USDC/USDm", [[0, 10, 1]]],
          ["celo", "USDT/USDm", [[0, 20, 2]]],
        ],
        [
          [34, { celo: 1 }],
          [46, { celo: 1.5 }],
        ],
      ),
      scenario(
        "a breach after a quiet week starts at zero",
        [
          [
            "celo",
            "USDC/USDm",
            [
              [0, 0, 1],
              [168, 168, 1],
            ],
          ],
        ],
        [[174, { celo: 0.25 }]],
      ),
      scenario(
        "a rebalance of any pool on the chain resets the wait",
        [
          ["monad", "USDC/USDm", [[0, 10, 1]]],
          [
            "monad",
            "AUSD/USDm",
            [
              [0, 0, 1],
              [55, 0, 55],
            ],
          ],
        ],
        [
          [54, { monad: 1.2222 }],
          [55, { monad: 0 }],
          [64, { monad: 0.25 }],
        ],
      ),
      scenario(
        "a stall on one chain leaves the others alone",
        [
          ["celo", "USDC/USDm", [[0, 10, 1]]],
          ["monad", "USDC/USDm", [[0, 0, 1]]],
        ],
        [[46, { celo: 1.5, monad: 0 }]],
      ),
      scenario(
        "pools returning to range end the need",
        [
          [
            "celo",
            "USDC/USDm",
            [
              [0, 10, 1],
              [60, 0, 1],
            ],
          ],
        ],
        [
          [59, { celo: 2.0417 }],
          [60, { celo: 0 }],
        ],
      ),
      scenario(
        "the FX clock stands still over the weekend and keeps its value",
        [["celo", "EURm/USDm", [[0, 9, 1]]]],
        [
          [45, { celo: 1.5 }],
          [70, { celo: 1.5 }],
          [96, { celo: 1.5 }],
          [102, { celo: 1.75 }],
        ],
      ),
      scenario(
        "an FX breach before the weekend does not fire on Monday at 00:00",
        [["celo", "EURm/USDm", [[0, 39, 1]]]],
        [
          [96, { celo: 0.25 }],
          [115, { celo: 1.0417 }],
        ],
      ),
      scenario(
        "a USD pool keeps counting over the weekend",
        [["celo", "USDC/USDm", [[0, 45, 1]]]],
        [[93, { celo: 2 }]],
      ),
      scenario(
        "a pool without a readable pair is not treated as FX",
        [["celo", "42220-0xabc", [[0, 45, 1]]]],
        [[93, { celo: 2 }]],
      ),
      scenario(
        "a chain without its own limit gets the default",
        [["newchain", "USDC/USDm", [[0, 10, 1]]]],
        [[118, { newchain: 1.5 }]],
      ),
      scenario(
        "a pool that was never rebalanced counts from its breach",
        [["polygon", "USDC/USDm", [[0, 10, 0]]]],
        [[118, { polygon: 1.5 }]],
      ),
    ];
    const fixture = join(directory, "rules.test.json");
    writeFileSync(
      fixture,
      JSON.stringify({ evaluation_interval: "1h", tests }),
    );
    command(promtool, ["test", "rules", fixture]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
