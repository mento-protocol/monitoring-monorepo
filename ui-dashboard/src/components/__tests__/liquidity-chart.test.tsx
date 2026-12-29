import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolSnapshot } from "@/lib/types";

const plotlyMock = vi.hoisted(() => {
  const capturedPlotProps: Array<{ data?: Array<{ y?: number[] }> }> = [];

  function MockPlot(props: { data?: Array<{ y?: number[] }> }) {
    capturedPlotProps.push(props);
    return null;
  }

  return { capturedPlotProps, MockPlot };
});

vi.mock("@/lib/react-plotly-basic", () => ({
  default: plotlyMock.MockPlot,
}));

vi.mock("next/dynamic", () => ({
  default: () => plotlyMock.MockPlot,
}));

import { LiquidityChart } from "@/components/liquidity-chart";

const BASE_POOL: Pool = {
  id: "42220-0x000000000000000000000000000000000000aaaa",
  chainId: 42220,
  token0: null,
  token1: null,
  source: "FPMM",
  createdAtBlock: "1",
  createdAtTimestamp: "1",
  updatedAtBlock: "1",
  updatedAtTimestamp: "1",
  token0Decimals: 18,
  token1Decimals: 18,
  tokenDecimalsKnown: true,
};

function snapshot({
  reserves0,
  reserves1,
}: {
  reserves0: string;
  reserves1: string;
}): PoolSnapshot {
  return {
    id: "snap-1",
    poolId: BASE_POOL.id,
    timestamp: "1767225600",
    reserves0,
    reserves1,
    swapCount: 1,
    swapVolume0: "0",
    swapVolume1: "0",
    rebalanceCount: 0,
    cumulativeSwapCount: 1,
    cumulativeVolume0: "0",
    cumulativeVolume1: "0",
    blockNumber: "1",
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1767225600 * 1000));
  plotlyMock.capturedPlotProps.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LiquidityChart", () => {
  it("plots overlapping USD reserve values for equivalent USDm-base and USDm-quote pools", () => {
    renderToStaticMarkup(
      <LiquidityChart
        snapshots={[
          snapshot({
            reserves0: "200000000000000000000",
            reserves1: "100000000000000000000",
          }),
        ]}
        pool={{
          ...BASE_POOL,
          oraclePrice: "2000000000000000000000000",
        }}
        token0Symbol="USDm"
        token1Symbol="TESTm"
      />,
    );

    renderToStaticMarkup(
      <LiquidityChart
        snapshots={[
          snapshot({
            reserves0: "100000000000000000000",
            reserves1: "200000000000000000000",
          }),
        ]}
        pool={{
          ...BASE_POOL,
          oraclePrice: "2000000000000000000000000",
        }}
        token0Symbol="TESTm"
        token1Symbol="USDm"
      />,
    );

    const [usdmBasePlot, usdmQuotePlot] = plotlyMock.capturedPlotProps;

    expect(usdmBasePlot?.data?.[0]?.y).toEqual([200]);
    expect(usdmBasePlot?.data?.[1]?.y).toEqual([200]);
    expect(usdmQuotePlot?.data?.[0]?.y).toEqual([200]);
    expect(usdmQuotePlot?.data?.[1]?.y).toEqual([200]);
  });

  it("shows token amounts when neither token is USDm", () => {
    renderToStaticMarkup(
      <LiquidityChart
        snapshots={[
          snapshot({
            reserves0: "100000000000000000000",
            reserves1: "200000000000000000000",
          }),
        ]}
        pool={{ ...BASE_POOL, oraclePrice: "2000000000000000000000000" }}
        token0Symbol="axlEUROC"
        token1Symbol="EURm"
      />,
    );
    const traces = plotlyMock.capturedPlotProps.at(-1)?.data as Array<{
      name: string;
      y: number[];
    }>;
    expect(traces.map((t) => [t.name, t.y[0]])).toEqual([
      ["axlEUROC", 100],
      ["EURm", 200],
    ]);
  });

  it("wraps the plot in role=figure with a token-aware accessible name and sr-only summary (WCAG 1.1.1)", () => {
    const html = renderToStaticMarkup(
      <LiquidityChart
        snapshots={[
          snapshot({
            reserves0: "200000000000000000000",
            reserves1: "100000000000000000000",
          }),
        ]}
        pool={{
          ...BASE_POOL,
          oraclePrice: "2000000000000000000000000",
        }}
        token0Symbol="USDm"
        token1Symbol="TESTm"
      />,
    );

    expect(html).toContain('role="figure"');
    expect(html).toContain(
      'aria-label="Pool reserves over time chart for USDm and TESTm"',
    );
    expect(html).toContain("sr-only");
    expect(html).toContain("Pool reserves over time for USDm and TESTm");
  });
});
