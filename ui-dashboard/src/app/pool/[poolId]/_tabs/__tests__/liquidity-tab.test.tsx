import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { LiquidityEvent, Pool } from "@/lib/types";

const mockUseGQL = vi.fn();

vi.mock("@/lib/graphql", () => ({
  useGQL: (...args: unknown[]) => mockUseGQL(...args),
}));
vi.mock("@/components/address-labels-provider", () => ({
  useAddressLabels: () => ({ getName: () => "", getTags: () => [] }),
}));
vi.mock("@/components/network-provider", () => ({
  useNetwork: () => ({
    network: {
      id: "polygon-mainnet",
      chainId: 137,
      explorerBaseUrl: "https://polygonscan.com",
      tokenSymbols: { "0xt0": "EUROP", "0xt1": "EURm" },
      addressLabels: {},
    },
  }),
}));
vi.mock("@/components/liquidity-chart", () => ({
  LiquidityChart: () => null,
}));
vi.mock("@/components/sender-cell", () => ({ SenderCell: () => <td /> }));
vi.mock("@/components/tags-cell", () => ({ TagsCell: () => <td /> }));
vi.mock("@/components/tx-hash-cell", () => ({ TxHashCell: () => <td /> }));
vi.mock("@/components/pagination", () => ({ Pagination: () => null }));
vi.mock("@/components/table-search", () => ({ TableSearch: () => null }));

import { LiquidityTab } from "../liquidity-tab";

const POOL = {
  id: "137-0xpool",
  chainId: 137,
  token0: "0xt0",
  token1: "0xt1",
  source: "fpmm_factory",
  token0Decimals: 6,
  token1Decimals: 18,
  tokenDecimalsKnown: true,
} as Pool;

const DEPOSIT = {
  id: "l1",
  chainId: 137,
  poolId: POOL.id,
  kind: "MINT",
  sender: "0xsender",
  amount0: "4000000",
  amount1: "5000000000000000000",
  liquidity: "6000000000000000000",
  txHash: "0xtx",
  blockNumber: "1",
  blockTimestamp: "1767225600",
} as LiquidityEvent;

function renderTab(search: string): string {
  mockUseGQL.mockReturnValue({
    data: { LiquidityEvent: [DEPOSIT] },
    isLoading: false,
  });
  return renderToStaticMarkup(
    <LiquidityTab
      poolId={POOL.id}
      limit={25}
      pool={POOL}
      search={search}
      onSearchChange={() => undefined}
    />,
  );
}

describe("LiquidityTab", () => {
  it("scales amounts with each token's decimals", () => {
    const html = renderTab("");
    expect(html).toContain(">4.00<");
    expect(html).toContain(">5.00<");
    expect(html).not.toContain(">0.00<");
  });

  it("finds a row by the real amount of a 6-decimal token", () => {
    expect(renderTab("4.00")).toContain(">4.00<");
  });
});
