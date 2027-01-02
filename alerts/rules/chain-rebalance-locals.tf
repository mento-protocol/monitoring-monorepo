# PromQL for `No Rebalance on Chain` in rules-fpmms.tf: one alert per chain when
# pools need a rebalance and none on that chain gets one.
#
# The clock. For every pool past its rebalance threshold, measure the time since
# the later of (a) the start of its breach and (b) the last rebalance of ANY pool
# on the chain. The chain's wait is the longest of those. Consequences:
#   - a chain whose pools are all in range has no wait, however long it is idle;
#   - any rebalance on the chain sets the wait back to zero;
#   - a pool that breaches after a quiet week starts at zero, not at a week;
#   - a pool back in range does not count, even if its breach marker stayed open
#     (`deviation_breach_confirmed_promql` in main.tf).
#
# FX pools count trading time only. Their market is closed from Friday 21:00 to
# Monday 00:00 UTC (`fx_weekend_gate_promql` plus the reopen grace hour in
# main.tf). The clock stands still in that window: it neither starts an alert on
# Monday at 00:00 nor ends one on Friday at 21:00.
locals {
  # Hours a needed rebalance may take before the chain counts as stalled.
  # Derived from `mento_pool_last_rebalanced_at` and
  # `mento_pool_deviation_breach_start`, 2026-08-31 to 2026-12-29, 5m steps:
  #   celo (42220)   860 waits, p98  8h, p99 18h, 5 above 24h
  #   monad (143)    379 waits, p98 34h, p99 49h, 7 above 36h
  #   polygon (137)   37 waits, too few for percentiles, 4 above 72h
  # Replayed over the last 60 of those days this fires 9 times in total (4 Celo,
  # 2 Monad, 3 Polygon), 3 of them in the stall of 2026-10-31 to 2026-11-06.
  chain_rebalance_limit_hours = {
    "42220" = 24
    "143"   = 36
    "137"   = 72
  }
  # A chain that is not listed yet, so that adding one cannot leave it unwatched.
  chain_rebalance_default_limit_hours = 72

  # Trading weeks start Monday 00:00 UTC (345600 = Monday 1970-01-05) and run
  # 117h, to Friday 21:00. Maps a timestamp after that anchor to the trading
  # seconds between the two.
  chain_rebalance_trading_seconds_format = "(floor((%s - 345600) / 604800) * 421200 + clamp_max((%s - 345600) %% 604800, 421200))"

  chain_rebalance_last_promql   = "max by (chain_id, chain_name) (mento_pool_last_rebalanced_at)"
  chain_rebalance_needed_promql = local.deviation_breach_confirmed_promql
  # Per needy pool: the later of its breach start and the chain's last rebalance.
  chain_rebalance_wait_start_promql = format(
    "((%s > on(chain_id) group_left() max by (chain_id) (mento_pool_last_rebalanced_at)) or (%s * 0 + on(chain_id) group_left() max by (chain_id) (mento_pool_last_rebalanced_at)))",
    local.chain_rebalance_needed_promql,
    local.chain_rebalance_needed_promql,
  )
  # Same FX test as main.tf: a well-formed pair with a leg that is not USD-pegged.
  chain_rebalance_fx_wait_start_promql = format(
    "(%s and on(chain_id, pool_id) mento_pool_deviation_breach_start{pair!~\"%s\",pair=~\".+/.+\"})",
    local.chain_rebalance_wait_start_promql,
    local.usd_pegged_pair_regex,
  )
  chain_rebalance_wait_promql = format(
    "max by (chain_id, chain_name) ((scalar(%s) - %s) or (time() - %s))",
    format(local.chain_rebalance_trading_seconds_format, "vector(time())", "vector(time())"),
    format(
      local.chain_rebalance_trading_seconds_format,
      local.chain_rebalance_fx_wait_start_promql,
      local.chain_rebalance_fx_wait_start_promql,
    ),
    local.chain_rebalance_wait_start_promql,
  )
  chain_rebalance_limit_promql = format(
    "((%s) or on(chain_id) (%s * 0 + %d))",
    join(" or ", [
      for chain_id, hours in local.chain_rebalance_limit_hours :
      format("(max by (chain_id, chain_name) (mento_pool_last_rebalanced_at{chain_id=\"%s\"}) * 0 + %d)", chain_id, hours)
    ]),
    local.chain_rebalance_last_promql,
    local.chain_rebalance_default_limit_hours,
  )

  # Share of the limit used up; above 1 the chain is stalled. Every chain always
  # has a value (0 = nothing to rebalance), because the rule uses `KeepLast`: an
  # empty query must only ever mean "no data", never "all pools are fine".
  chain_rebalance_stall_promql = format(
    "((%s) / on(chain_id, chain_name) (%s * 3600)) or on(chain_id) (%s * 0)",
    local.chain_rebalance_wait_promql,
    local.chain_rebalance_limit_promql,
    local.chain_rebalance_last_promql,
  )

  # Annotation inputs, present for every chain for the same reason.
  chain_rebalance_annotation_queries = [
    {
      ref_id = "Pools"
      expr   = "count by (chain_id, chain_name) (${local.chain_rebalance_needed_promql}) or on(chain_id) (${local.chain_rebalance_last_promql} * 0)"
    },
    {
      ref_id = "LastRebalancedAt"
      expr   = local.chain_rebalance_last_promql
    },
    {
      ref_id = "IdleAge"
      expr   = "time() - ${local.chain_rebalance_last_promql}"
    },
    {
      ref_id = "LimitHours"
      expr   = local.chain_rebalance_limit_promql
    },
  ]
}
