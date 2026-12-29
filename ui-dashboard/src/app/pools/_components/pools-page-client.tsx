"use client";

import { Suspense, useState, useCallback, useMemo, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Link from "next/link";
import { buildPoolDetailHref, buildPoolsFilterUrl } from "@/lib/routing";
import { useGQL } from "@/lib/graphql";
import { preloadPoolDetail } from "@/lib/pool-detail-preload";
import {
  showInitialSkeleton,
  useAllNetworksData,
} from "@/hooks/use-all-networks-data";
import type { InitialNetworkData } from "@/lib/fetch-all-networks";
import { buildGlobalPoolEntries } from "@/lib/global-pool-entries";
import { DEFAULT_SWAPS_LIMIT } from "@/lib/constants";
import { RECENT_SWAPS, POOL_SWAPS } from "@/lib/queries";
import {
  truncateAddress,
  formatWei,
  relativeTimeOrTimestamp,
  timestampOrUtc,
  formatBlock,
  isNamespacedPoolId,
  isValidAddress,
} from "@/lib/format";
import { useNowSeconds } from "@/hooks/use-now-seconds";
import { poolName, tokenSymbol } from "@/lib/tokens";
import {
  GlobalPoolsTable,
  type GlobalPoolEntry,
} from "@/components/global-pools-table";
import { ChainIcon } from "@/components/chain-icon";
import { ChainFilterControl } from "@/components/chain-filter-control";
import * as chainFilter from "@/lib/chain-filter";
import { useUrlChainFilter } from "@/hooks/use-url-chain-filter";
import {
  NETWORKS,
  networkIdForChainId,
  DEFAULT_NETWORK,
  type Network,
} from "@/lib/networks";
import type { Pool, SwapEvent } from "@/lib/types";
import { Table, Row, Th, Td } from "@/components/table";
import { EmptyBox, ErrorBox, Tile } from "@/components/feedback";
import { PoolsTableSkeleton } from "@/components/pools-table-skeleton";
import { LimitSelect } from "@/components/controls";
import { SenderCell } from "@/components/sender-cell";
import { SwapsTableSkeleton } from "./pools-skeletons";

export function PoolsPageClient({
  initialNetworkData,
  initialNetworkDataFetchedAtMs,
  initialIsWeekend = false,
}: {
  initialNetworkData?: InitialNetworkData[] | undefined;
  initialNetworkDataFetchedAtMs?: number | undefined;
  initialIsWeekend?: boolean;
}) {
  return (
    <Suspense>
      <PoolsContent
        initialNetworkData={initialNetworkData}
        initialNetworkDataFetchedAtMs={initialNetworkDataFetchedAtMs}
        initialIsWeekend={initialIsWeekend}
      />
    </Suspense>
  );
}

// eslint-disable-next-line max-lines-per-function -- Existing page component owns network data, table controls, and degraded-count messaging.
function PoolsContent({
  initialNetworkData,
  initialNetworkDataFetchedAtMs,
  initialIsWeekend,
}: {
  initialNetworkData?: InitialNetworkData[] | undefined;
  initialNetworkDataFetchedAtMs?: number | undefined;
  initialIsWeekend: boolean;
}) {
  "use memo";

  // `initialNetworkData` lets first paint render the full pools table from
  // SSR data instead of a 3-row `<Skeleton />` — fixes the 0.49 CLS that
  // lhci flagged on this route (BACKLOG "Lighthouse CI Follow-Ups"). The
  // hook's `fallbackData` branch turns off mount revalidation on a cold SWR
  // cache when the payload is fresh (< SSR_FRESH_ENOUGH_MS), so that first
  // paint fires zero client GraphQL requests; older SSR payloads paint
  // instantly and revalidate immediately. The seed's bounded daily history
  // is intentional: this route only consumes 24h/7d/30d windows, and a later
  // normal poll replaces it with the complete client payload.
  const { networkData, isLoading: poolsLoading } = useAllNetworksData(
    initialNetworkData,
    initialNetworkDataFetchedAtMs,
    "pools",
  );
  const searchParams = useSearchParams();
  const { replace } = useRouter();

  // ReadonlyURLSearchParams methods rely on `this` (prototype-based);
  // destructuring breaks runtime, so calls stay member-form.
  // react-doctor-disable-next-line react-doctor/react-compiler-destructure-method
  const poolFilter = searchParams.get("pool") ?? "";
  const limit = Math.max(
    1,
    // react-doctor-disable-next-line react-doctor/react-compiler-destructure-method
    Number(searchParams.get("limit") ?? String(DEFAULT_SWAPS_LIMIT)) ||
      DEFAULT_SWAPS_LIMIT,
  );

  const [filterInput, setFilterInput] = useState(poolFilter);
  const [filterError, setFilterError] = useState("");

  const prevPoolFilterRef = useRef(poolFilter);
  if (prevPoolFilterRef.current !== poolFilter) {
    prevPoolFilterRef.current = poolFilter;
    setFilterInput(poolFilter);
    setFilterError("");
  }

  const chainOptions = useMemo(() => {
    return chainFilter.availableProductionChainOptions(
      networkData.map((data) => data.network),
    );
  }, [networkData]);
  const { chainId, updateChainId } = useUrlChainFilter(chainOptions);
  const chainIdIn = useMemo(
    () => chainFilter.activeChainIds(chainId, chainOptions),
    [chainId, chainOptions],
  );

  const {
    entries: allEntries,
    volume24hByKey,
    volume7dByKey,
    tvlChangeWoWByKey,
    olsPoolKeys,
    cdpPoolKeys,
    reservePoolKeys,
  } = useMemo(() => buildGlobalPoolEntries(networkData), [networkData]);
  const entries = useMemo(
    () => filterPoolsByChain(allEntries, chainId),
    [allEntries, chainId],
  );
  const selectedNetworkData = useMemo(
    () => filterNetworkDataByChain(networkData, chainId),
    [networkData, chainId],
  );

  const poolsByNamespacedId = useMemo(() => {
    const m = new Map<string, GlobalPoolEntry>();
    for (const e of allEntries) m.set(e.pool.id, e);
    return m;
  }, [allEntries]);

  const poolNames = useMemo(() => {
    const m: Record<string, string> = {};
    for (const [id, { pool, network }] of poolsByNamespacedId) {
      m[id] = poolName(network, pool.token0, pool.token1);
    }
    return m;
  }, [poolsByNamespacedId]);

  const activePoolFilter = useMemo(
    () =>
      resolveActivePoolFilter({
        poolFilter,
        poolsLoading,
        poolsByNamespacedId,
      }),
    [poolFilter, poolsLoading, poolsByNamespacedId],
  );
  // Raw-address URLs resolve once the cross-chain pool list is available.
  // Until then the page shows recent swaps instead of querying a raw ID.

  const swapQuery = activePoolFilter ? POOL_SWAPS : RECENT_SWAPS;
  const swapVars = activePoolFilter
    ? { poolId: activePoolFilter, limit }
    : { chainIdIn, limit };
  const {
    data: swapsData,
    error: swapsErr,
    isLoading: swapsLoading,
  } = useGQL<{ SwapEvent: SwapEvent[] }>(swapQuery, swapVars);

  const swaps = swapsData?.SwapEvent ?? [];
  const failedNetworks = selectedNetworkData.filter((n) => n.error !== null);
  const liveHealthFailures = selectedNetworkData.filter(
    (n) => n.error === null && n.liveHealthError != null,
  );

  const setURL = useCallback(
    (pool: string, lim: number) => {
      // Read live URL from window.location, not the closed-over `searchParams`
      // snapshot. `useTableSort` updates sort params via `history.replaceState`
      // which doesn't notify Next.js's router, so `searchParams` lags behind
      // the real URL. Without this, a sort click followed by a filter/limit
      // change rebuilds the URL from the stale snapshot and silently strips
      // `poolsSort` / `poolsDir`.
      const live = new URLSearchParams(window.location.search);
      replace(buildPoolsFilterUrl(live, pool, lim), {
        scroll: false,
      });
    },
    [replace],
  );

  const applyFilter = useCallback(() => {
    const v = filterInput.trim();
    const resolved = resolvePoolFilter(v, poolsByNamespacedId);
    if (resolved === null) {
      setFilterError("Invalid pool filter (expected 0x… or {chainId}-0x…)");
      return;
    }
    setFilterError("");
    setURL(resolved, limit);
  }, [filterInput, poolsByNamespacedId, limit, setURL]);

  const clearFilter = useCallback(() => {
    setFilterInput("");
    setFilterError("");
    setURL("", limit);
  }, [limit, setURL]);

  const latestBlock = swaps.length > 0 ? swaps[0]!.blockNumber : null;

  return (
    <div className="space-y-8">
      <PoolsSummary
        pools={poolsLoading ? "…" : String(entries.length)}
        swaps={swapsLoading ? "…" : `${swaps.length} swaps`}
        latestBlock={latestBlock ? formatBlock(latestBlock) : "—"}
      />

      {failedNetworks.map((net) => (
        <ErrorBox
          key={net.network.id}
          message={`${net.network.label}: Failed to load pools — ${net.error?.message}`}
        />
      ))}
      {liveHealthFailures.map((net) => (
        <ErrorBox
          key={`${net.network.id}-live-health`}
          message={`${net.network.label}: Live pool health refresh failed — showing the last confirmed state (${net.liveHealthError?.message})`}
        />
      ))}

      <section aria-labelledby="pools-heading">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="pools-heading" className="text-lg font-semibold text-white">
            Pools
          </h2>
          <ChainFilterControl
            value={chainId}
            options={chainOptions}
            onChange={updateChainId}
          />
        </div>
        {showInitialSkeleton(poolsLoading, networkData.length) ? (
          // Matches the real GlobalPoolsTable's 45px header / 58px row
          // rhythm (`PoolsTableSkeleton`, `@/components/pools-table-skeleton`)
          // — same shape this route's own `loading.tsx` and the homepage
          // stand-ins reserve, not the shared TableSkeleton's generic 36/44.
          <PoolsTableSkeleton />
        ) : failedNetworks.length === 0 && entries.length === 0 ? (
          <EmptyBox message={emptyPoolsMessage(chainId)} />
        ) : (
          <GlobalPoolsTable
            entries={entries}
            initialIsWeekend={initialIsWeekend}
            volume24hByKey={volume24hByKey}
            volume7dByKey={volume7dByKey}
            tvlChangeWoWByKey={tvlChangeWoWByKey}
            olsPoolKeys={olsPoolKeys}
            cdpPoolKeys={cdpPoolKeys}
            reservePoolKeys={reservePoolKeys}
          />
        )}
      </section>

      <section aria-labelledby="swaps-heading">
        <h2
          id="swaps-heading"
          className="text-lg font-semibold text-white mb-3"
        >
          {activePoolFilter
            ? `Swaps for ${poolNames[activePoolFilter] ?? truncateAddress(activePoolFilter)}`
            : "Recent Swaps"}
        </h2>

        <div className="mb-4 flex flex-wrap items-center gap-3">
          <label htmlFor="pool-filter" className="text-sm text-slate-400">
            Filter by pool:
          </label>
          <input
            id="pool-filter"
            type="text"
            value={filterInput}
            onChange={(e) => {
              setFilterInput(e.target.value);
              setFilterError("");
            }}
            onKeyDown={(e) => e.key === "Enter" && applyFilter()}
            placeholder="0x… or 42220-0x…"
            aria-label="Filter swaps by pool ID or pool address"
            aria-describedby={filterError ? "filter-error" : undefined}
            aria-invalid={filterError ? true : undefined}
            className="w-96 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm font-mono text-slate-200 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
          <button
            onClick={applyFilter}
            className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 focus:ring-offset-slate-950"
          >
            Apply
          </button>
          {poolFilter && (
            <button
              onClick={clearFilter}
              className="rounded-md bg-slate-700 px-3 py-1.5 text-sm font-medium text-slate-300 hover:bg-slate-600 focus:outline-none focus:ring-2 focus:ring-slate-500"
            >
              Clear
            </button>
          )}
          <LimitSelect
            id="limit-select"
            value={limit}
            onChange={(l) => setURL(activePoolFilter, l)}
          />
        </div>

        {filterError && (
          <p
            id="filter-error"
            className="mb-3 text-sm text-red-400"
            role="alert"
          >
            {filterError}
          </p>
        )}

        {swapsErr ? (
          <ErrorBox message={`Failed to load swaps: ${swapsErr.message}`} />
        ) : swapsLoading ? (
          // `limit` (not a hardcoded row count) so the skeleton always
          // matches the selected page size — real SwapTable renders exactly
          // `limit` rows, header 45px + rows 37px (`SwapsTableSkeleton`'s
          // locally measured rhythm — see pools-skeletons.tsx; the shared
          // TableSkeleton's 36/44 is calibrated for other tables). Clamped
          // to LimitSelect's largest option (100) so a crafted `?limit=`
          // value in the URL can't blow up the placeholder row count.
          <SwapsTableSkeleton rows={Math.min(limit, 100)} />
        ) : swaps.length === 0 ? (
          <EmptyBox
            message={
              poolFilter
                ? "No swaps found for this pool."
                : "No swap events yet."
            }
          />
        ) : (
          <SwapTable
            swaps={swaps}
            showPool={!poolFilter}
            poolNames={poolNames}
            poolsByNamespacedId={poolsByNamespacedId}
          />
        )}
      </section>
    </div>
  );
}

function PoolsSummary({
  pools,
  swaps,
  latestBlock,
}: {
  pools: string;
  swaps: string;
  latestBlock: string;
}) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <Tile label="Pools" value={pools} />
      <Tile label="Showing" value={swaps} />
      <Tile label="Latest Swap Block" value={latestBlock} />
    </div>
  );
}

function matchesChain(
  candidateChainId: number,
  selectedChainId: number | null,
): boolean {
  return selectedChainId === null || candidateChainId === selectedChainId;
}

function filterPoolsByChain(
  entries: GlobalPoolEntry[],
  chainId: number | null,
): GlobalPoolEntry[] {
  return entries.filter((entry) =>
    matchesChain(entry.network.chainId, chainId),
  );
}

function filterNetworkDataByChain<T extends { network: Network }>(
  networkData: T[],
  chainId: number | null,
): T[] {
  return networkData.filter((data) =>
    matchesChain(data.network.chainId, chainId),
  );
}

function emptyPoolsMessage(chainId: number | null): string {
  return chainId === null
    ? "No pools found across any chain."
    : "No pools found on the selected chain.";
}

function resolvePoolFilter(
  raw: string,
  poolsByNamespacedId: Map<string, GlobalPoolEntry>,
): string | null {
  if (!raw) return "";
  if (isNamespacedPoolId(raw)) return raw;
  if (!isValidAddress(raw)) return null;
  const lower = raw.toLowerCase();
  for (const [id] of poolsByNamespacedId) {
    if (id.toLowerCase().endsWith(lower)) return id;
  }
  return raw;
}

function resolveActivePoolFilter({
  poolFilter,
  poolsLoading,
  poolsByNamespacedId,
}: {
  poolFilter: string;
  poolsLoading: boolean;
  poolsByNamespacedId: Map<string, GlobalPoolEntry>;
}): string {
  const resolved = resolvePoolFilter(poolFilter, poolsByNamespacedId);
  if (resolved === null) return poolFilter;
  if (!poolFilter || isNamespacedPoolId(poolFilter)) return resolved;
  return resolved === poolFilter && poolsLoading ? "" : resolved;
}

function networkForChainId(chainId: number): Network {
  const id = networkIdForChainId(chainId);
  return id ? NETWORKS[id] : NETWORKS[DEFAULT_NETWORK];
}

/** Both sides of a swap as "amount symbol", scaled with each token's decimals. */
function swapAmounts(
  swap: SwapEvent,
  pool: Pool | undefined,
  network: Network,
): { sold: string; bought: string } {
  const sym0 = tokenSymbol(network, pool?.token0 ?? null);
  const sym1 = tokenSymbol(network, pool?.token1 ?? null);
  const amount0 = (raw: string) =>
    `${formatWei(raw, pool?.token0Decimals ?? 18)} ${sym0}`;
  const amount1 = (raw: string) =>
    `${formatWei(raw, pool?.token1Decimals ?? 18)} ${sym1}`;
  return BigInt(swap.amount0In) > BigInt(0)
    ? { sold: amount0(swap.amount0In), bought: amount1(swap.amount1Out) }
    : { sold: amount1(swap.amount1In), bought: amount0(swap.amount0Out) };
}

function SwapTable({
  swaps,
  showPool,
  poolNames,
  poolsByNamespacedId,
}: {
  swaps: SwapEvent[];
  showPool: boolean;
  poolNames: Record<string, string>;
  poolsByNamespacedId: Map<string, GlobalPoolEntry>;
}) {
  const nowSeconds = useNowSeconds();
  return (
    <Table>
      <thead>
        <tr className="border-b border-slate-800 bg-slate-900/50">
          <Th>Chain</Th>
          {showPool && <Th>Pool</Th>}
          <Th>Sender</Th>
          <Th>Trader</Th>
          <Th align="right">Sold</Th>
          <Th align="right">Bought</Th>
          <Th align="right">Block</Th>
          <Th>Time</Th>
        </tr>
      </thead>
      <tbody>
        {swaps.map((s) => {
          const entry = poolsByNamespacedId.get(s.poolId);
          const network = entry?.network ?? networkForChainId(s.chainId);
          const pool: Pool | undefined = entry?.pool;
          const { sold, bought } = swapAmounts(s, pool, network);
          return (
            <Row key={s.id}>
              <td className="px-4 py-2">
                <ChainIcon network={network} />
              </td>
              {showPool && (
                <td className="px-4 py-2">
                  <Link
                    href={buildPoolDetailHref(s.poolId)}
                    className="text-sm font-medium text-indigo-400 hover:text-indigo-300"
                    title={s.poolId}
                    onFocus={() => preloadPoolDetail(network, s.poolId)}
                    onMouseEnter={() => preloadPoolDetail(network, s.poolId)}
                  >
                    {poolNames[s.poolId] ?? truncateAddress(s.poolId)}
                  </Link>
                </td>
              )}
              <SenderCell address={s.sender} chainId={s.chainId} />
              <SenderCell address={s.recipient} chainId={s.chainId} />
              <Td mono small align="right">
                {sold}
              </Td>
              <Td mono small align="right">
                {bought}
              </Td>
              <Td mono small muted align="right">
                {formatBlock(s.blockNumber)}
              </Td>
              <Td
                small
                muted
                title={timestampOrUtc(s.blockTimestamp, nowSeconds)}
              >
                {relativeTimeOrTimestamp(s.blockTimestamp, nowSeconds)}
              </Td>
            </Row>
          );
        })}
      </tbody>
    </Table>
  );
}
