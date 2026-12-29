/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next-auth/react", () => ({
  useSession: () => ({ status: "authenticated", data: { user: {} } }),
}));
vi.mock("@/components/network-provider", () => ({
  useNetwork: () => ({ network: { chainId: 42220, addressLabels: {} } }),
}));

import {
  AddressLabelsProvider,
  useAddressLabels,
} from "@/components/address-labels-provider";

const ADDRESS = `0x${"a".repeat(40)}`;
let labels: ReturnType<typeof useAddressLabels>;
let finishPut: (response: Response) => void;
let root: Root;

function Probe() {
  labels = useAddressLabels();
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) =>
    init?.method === "PUT"
      ? new Promise<Response>((resolve) => {
          finishPut = resolve;
        })
      : Promise.resolve(Response.json({})),
  );
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AddressLabelsProvider>
          <Probe />
        </AddressLabelsProvider>
      </SWRConfig>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function save(
  createOnly: boolean,
): Promise<{ result: Promise<unknown> }> {
  let result!: Promise<unknown>;
  await act(async () => {
    result = labels
      .upsertEntry(ADDRESS, { name: "Mine", tags: [], createOnly })
      .catch((error: unknown) => error);
  });
  return { result };
}

it("does not count a create as saved before the server confirms it", async () => {
  const { result } = await save(true);
  expect(labels.isCustom(ADDRESS)).toBe(false);

  await act(async () => {
    finishPut(Response.json({ error: "has a label" }, { status: 409 }));
    await result;
  });
  expect(String(await result)).toContain("has a label");
  expect(labels.isCustom(ADDRESS)).toBe(false);
});

it("shows an edit at once", async () => {
  await save(false);
  expect(labels.isCustom(ADDRESS)).toBe(true);
  await act(async () => finishPut(Response.json({ ok: true })));
});
