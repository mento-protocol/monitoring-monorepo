/** @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { lookAheadTarget, readXRange, relayoutAction } from "../oracle-chart";

// Plotly emits X range as ISO-ish strings; convert to unix seconds.
const sec = (iso: string) => new Date(iso).getTime() / 1000;

describe("readXRange", () => {
  it("parses the individual-key form (drag pan / wheel-X zoom)", () => {
    const out = readXRange({
      "xaxis.range[0]": "2026-05-01T00:00:00Z",
      "xaxis.range[1]": "2026-05-08T00:00:00Z",
    });
    expect(out).not.toBeNull();
    expect(out![0]).toBe(sec("2026-05-01T00:00:00Z"));
    expect(out![1]).toBe(sec("2026-05-08T00:00:00Z"));
  });

  it("parses the array form (rangeslider drag)", () => {
    const out = readXRange({
      "xaxis.range": ["2026-05-01T00:00:00Z", "2026-05-08T00:00:00Z"],
    });
    expect(out).not.toBeNull();
    expect(out![1]).toBeGreaterThan(out![0]);
  });

  it("returns null for a Y-only relayout (the anti-double-fire guard)", () => {
    // The wheel handler's Y-zoom emits only yaxis.range — it must NOT trigger
    // a history fetch or a decimation re-scope.
    expect(readXRange({ "yaxis.range": [0.99, 1.01] })).toBeNull();
    expect(
      readXRange({ "yaxis.range[0]": 0.99, "yaxis.range[1]": 1.01 }),
    ).toBeNull();
  });

  it("reads a dragged range without a zone as UTC", () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    try {
      expect(
        readXRange({
          "xaxis.range[0]": "2026-07-01 10:00",
          "xaxis.range[1]": "2026-07-02",
        }),
      ).toEqual([Date.UTC(2026, 6, 1, 10) / 1000, Date.UTC(2026, 6, 2) / 1000]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns null for an autorange reset ("All" / double-click)', () => {
    expect(readXRange({ "xaxis.autorange": true })).toBeNull();
  });

  it("returns null for an empty / unrelated relayout", () => {
    expect(readXRange({})).toBeNull();
    expect(readXRange({ dragmode: "pan" })).toBeNull();
  });

  it("returns null for a degenerate (zero/negative-width) range", () => {
    expect(
      readXRange({
        "xaxis.range[0]": "2026-05-08T00:00:00Z",
        "xaxis.range[1]": "2026-05-01T00:00:00Z",
      }),
    ).toBeNull();
  });
});

describe("relayoutAction", () => {
  it('classifies an autorange reset as "reset" (not null)', () => {
    // The desync fix: the handler must clear the decimation window on reset so
    // the trace re-scopes to the full series. `readXRange` returns null here,
    // which previously left the stale zoom window pinned.
    expect(relayoutAction({ "xaxis.autorange": true })).toBe("reset");
    expect(readXRange({ "xaxis.autorange": true })).toBeNull();
  });

  it("returns the range for an explicit X-range change (pan / zoom)", () => {
    const action = relayoutAction({
      "xaxis.range[0]": "2026-05-01T00:00:00Z",
      "xaxis.range[1]": "2026-05-08T00:00:00Z",
    });
    expect(action).not.toBe("reset");
    expect(action).not.toBeNull();
    expect((action as [number, number])[1]).toBeGreaterThan(
      (action as [number, number])[0],
    );
  });

  it("returns null for a Y-only zoom (no X change, no reset)", () => {
    expect(relayoutAction({ "yaxis.range": [0.99, 1.01] })).toBeNull();
  });

  it("returns null for an unrelated relayout", () => {
    expect(relayoutAction({ dragmode: "pan" })).toBeNull();
  });
});

describe("lookAheadTarget", () => {
  const DAY = 86_400;
  const oldest = 1_000_000;

  it("fires when the left edge is within the fraction of a span of the oldest", () => {
    // span = 7d; left edge 0.1 span past oldest → within the 0.2 threshold.
    const left = oldest - 0.1 * 7 * DAY;
    const right = left + 7 * DAY;
    const target = lookAheadTarget([left, right], oldest, 0.2);
    expect(target).not.toBeNull();
    // Loads one fraction-span past the left edge.
    expect(target).toBeCloseTo(left - 0.2 * 7 * DAY, 3);
  });

  it("does not fire when the left edge has comfortable headroom", () => {
    // left edge a full span newer than oldest → far from the boundary.
    const right = oldest + 14 * DAY;
    const left = oldest + 7 * DAY;
    expect(lookAheadTarget([left, right], oldest, 0.2)).toBeNull();
  });

  it("fires when the left edge is already past the oldest loaded point", () => {
    const left = oldest - 3 * DAY;
    const right = left + 7 * DAY;
    expect(lookAheadTarget([left, right], oldest, 0.2)).not.toBeNull();
  });

  it("returns null for a zero/negative span", () => {
    expect(lookAheadTarget([oldest, oldest], oldest, 0.2)).toBeNull();
  });
});
