/** @vitest-environment jsdom */

// Tell React 19 we're in an act-compatible test environment.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Tests for the standalone <AddressLabelForm> extracted out of
 * AddressLabelEditor. Covers form behavior in isolation — no modal, no
 * dialog — so the detail page can render it inline without surprises.
 *
 * Pure-helper tests (resolveIsContractRow / resolveEffectiveName /
 * validateEntryForm) live in address-label-editor.test.ts and continue to
 * import from the editor module via re-export. This file covers
 * end-to-end form behavior the helpers don't reach (save/delete callbacks,
 * sanity check that no <dialog> renders, cancel button visibility).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// Typed via the provider's contract so `.mock.calls[0]` carries the right
// tuple shape (otherwise inferred as `[]` and indexing breaks).
const mockUpsertEntry = vi.fn<
  (
    address: string,
    entry: {
      name: string;
      tags: string[];
      notes?: string;
      isPublic?: boolean;
      createOnly?: boolean;
    },
  ) => Promise<void>
>(async () => undefined);
const mockDeleteEntry = vi.fn<(address: string) => Promise<void>>(
  async () => undefined,
);
const mockIsCustom = vi.fn<(address: string | null) => boolean>(() => false);

vi.mock("@/components/address-labels-provider", () => ({
  useAddressLabels: () => ({
    upsertEntry: mockUpsertEntry,
    deleteEntry: mockDeleteEntry,
    isCustom: mockIsCustom,
    customEntries: [],
  }),
}));

// TagInput uses ResizeObserver internally — jsdom doesn't ship one.
vi.mock("@/components/tag-input", () => ({
  TagInput: ({
    tags,
    onChange,
  }: {
    tags: string[];
    onChange: (tags: string[]) => void;
  }) => (
    <input
      data-testid="tag-input-stub"
      value={tags.join(",")}
      onChange={(e) =>
        onChange(
          e.target.value.split(",").flatMap((t) => {
            const v = t.trim();
            return v ? [v] : [];
          }),
        )
      }
    />
  ),
}));

import { AddressLabelForm } from "../address-label-form";

const VALID_ADDR = "0x" + "a".repeat(40);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mockUpsertEntry.mockClear();
  mockDeleteEntry.mockClear();
  mockIsCustom.mockClear();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function render(props: Parameters<typeof AddressLabelForm>[0]) {
  act(() => {
    root.render(<AddressLabelForm {...props} />);
  });
}

function setInputValue(id: string, value: string): void {
  const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `#${id}`,
  );
  if (!input) throw new Error(`#${id} not found`);
  act(() => {
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function clickByText(text: string): void {
  const buttons = Array.from(container.querySelectorAll("button"));
  const target = buttons.find((b) => b.textContent?.trim() === text);
  if (!target) {
    throw new Error(
      `clickByText: no <button> with text "${text}" — found: ${buttons
        .map((b) => `"${b.textContent?.trim()}"`)
        .join(", ")}`,
    );
  }
  act(() => {
    target.click();
  });
}

async function submit(): Promise<void> {
  const form = container.querySelector("form");
  if (!form) throw new Error("form not found");
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
}

describe("AddressLabelForm — sanity", () => {
  it("renders without a <dialog> element (extraction successful)", () => {
    render({ address: VALID_ADDR });
    expect(container.querySelector("dialog")).toBeNull();
  });

  it("renders the address as static text when not new", () => {
    render({ address: VALID_ADDR });
    // Address input only shows in new-address mode
    expect(container.querySelector("#al-address")).toBeNull();
    expect(container.textContent).toContain(VALID_ADDR);
  });

  it("renders the address as an editable input in new-address mode", () => {
    render({ address: "" });
    const input = container.querySelector<HTMLInputElement>("#al-address");
    expect(input).not.toBeNull();
    expect(input?.tagName).toBe("INPUT");
  });
});

describe("AddressLabelForm — adding a label for a labelled address", () => {
  it("asks for a create-only save and shows the refusal", async () => {
    mockUpsertEntry.mockRejectedValueOnce(
      new Error("This address already has a label."),
    );
    render({ address: "" });
    setInputValue("al-address", VALID_ADDR);
    setInputValue("al-name", "New name");
    await submit();
    expect(mockUpsertEntry.mock.calls[0]?.[1].createOnly).toBe(true);
    expect(container.querySelector("[role=alert]")?.textContent).toMatch(
      /already has a label/,
    );
  });

  it("asks for a create-only save for a known address without a loaded entry", async () => {
    render({ address: VALID_ADDR });
    setInputValue("al-name", "New name");
    await submit();
    expect(mockUpsertEntry.mock.calls[0]?.[1].createOnly).toBe(true);
  });

  it("stays create-only when a refresh delivers an entry while the form is open", async () => {
    const entry = { name: "Contract", tags: [], updatedAt: "" };
    render({ address: VALID_ADDR, initial: entry });
    mockIsCustom.mockReturnValue(true);
    render({ address: VALID_ADDR, initial: { ...entry, name: "Theirs" } });
    setInputValue("al-name", "New name");
    await submit();
    expect(mockUpsertEntry.mock.calls[0]?.[1].createOnly).toBe(true);
  });

  it("lets an edit replace the entry", async () => {
    mockIsCustom.mockReturnValue(true);
    render({
      address: VALID_ADDR,
      initial: { name: "Old", tags: [], updatedAt: "2026-01-01T00:00:00Z" },
    });
    setInputValue("al-name", "New name");
    await submit();
    expect(mockUpsertEntry.mock.calls[0]?.[1].createOnly).toBe(false);
  });
});

describe("AddressLabelForm — Cancel button visibility", () => {
  it("renders Cancel only when onCancel is provided (modal use)", () => {
    render({ address: VALID_ADDR, onCancel: () => undefined });
    const cancel = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    );
    expect(cancel).toBeDefined();
  });

  it("omits Cancel when onCancel is not provided (page use)", () => {
    render({ address: VALID_ADDR });
    const cancel = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    );
    expect(cancel).toBeUndefined();
  });
});

describe("AddressLabelForm — save flow", () => {
  it("blocks submission with a validation error when name and tags are empty", async () => {
    render({ address: VALID_ADDR });
    await submit();
    expect(mockUpsertEntry).not.toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/Name or at least one tag is required/);
  });

  it("calls upsertEntry + onSaved with sanitized name on a valid submit", async () => {
    const onSaved = vi.fn();
    render({ address: VALID_ADDR, onSaved });
    setInputValue("al-name", "  Whale Alice  ");
    await submit();
    expect(mockUpsertEntry).toHaveBeenCalledTimes(1);
    const [calledAddress, calledEntry] = mockUpsertEntry.mock.calls[0]!;
    expect(calledAddress).toBe(VALID_ADDR);
    expect(calledEntry).toMatchObject({
      name: "Whale Alice",
      tags: [],
      isPublic: false,
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("sends `notes: undefined` when notes is whitespace-only", async () => {
    render({ address: VALID_ADDR });
    setInputValue("al-name", "Alice");
    setInputValue("al-notes", "   ");
    await submit();
    const [, calledEntry] = mockUpsertEntry.mock.calls[0]!;
    expect(calledEntry.notes).toBeUndefined();
  });

  it("fires onSavingChange(true) before upsert and onSavingChange(false) after — used by the detail page to pin its remount key during in-flight optimistic updates", async () => {
    // Codex P2 race: the detail page's form key includes `entry.updatedAt`,
    // and `upsertEntry` bumps `updatedAt` optimistically before the PUT
    // resolves. Without onSavingChange the page can't suppress the remount,
    // and a double-click during the in-flight window can submit overlapping
    // writes. Pin the contract: callback fires true → resolve → false.
    let resolveUpsert: () => void = () => undefined;
    mockUpsertEntry.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUpsert = resolve;
        }),
    );
    const onSavingChange = vi.fn();
    render({ address: VALID_ADDR, onSavingChange });
    setInputValue("al-name", "Alice");

    // Submit but do NOT await — we need to inspect state mid-flight.
    const form = container.querySelector("form")!;
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });

    // Fired before the await — page sees `true` while the PUT is in flight.
    // (Callback now receives (saving, formId); page uses formId to ignore
    // stale callbacks from prior mounts after an address change.)
    expect(onSavingChange).toHaveBeenCalledWith(
      true,
      expect.any(String),
      expect.any(String),
    );
    expect(onSavingChange.mock.calls.map((c) => c[0])).toEqual([true]);

    // Resolve the upsert and drain microtasks so the finally block runs.
    await act(async () => {
      resolveUpsert();
      await Promise.resolve();
      await Promise.resolve();
    });

    // After resolve, the false signal lets the page snap its key to the
    // post-save updatedAt. The formId on `false` must equal the formId on
    // `true` — the page checks identity to discard stale callbacks.
    expect(onSavingChange.mock.calls.map((c) => c[0])).toEqual([true, false]);
    const trueCall = onSavingChange.mock.calls[0]!;
    const falseCall = onSavingChange.mock.calls[1]!;
    expect(trueCall[1]).toBe(falseCall[1]);
    expect(typeof trueCall[1]).toBe("string");
  });

  it("fires onSavingChange(false) on save failure so the page key unfreezes even when the PUT throws", async () => {
    // Without the finally branch, a failed save would leave the page key
    // pinned forever — subsequent successful saves on the same address
    // wouldn't remount on remote refresh, defeating the cross-tab guard.
    mockUpsertEntry.mockRejectedValueOnce(new Error("boom"));
    const onSavingChange = vi.fn();
    render({ address: VALID_ADDR, onSavingChange });
    setInputValue("al-name", "Alice");
    await submit();
    expect(onSavingChange.mock.calls.map((c) => c[0])).toEqual([true, false]);
    // Error surfaced to the user too.
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("boom");
  });
});

describe("AddressLabelForm — delete flow", () => {
  it("Remove label button is visible only for existing custom entries", () => {
    // No initial → new entry → no Remove button
    render({ address: VALID_ADDR });
    expect(
      Array.from(container.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("Remove label"),
      ),
    ).toBe(false);

    // With initial AND isCustom=true → existing custom entry → Remove visible.
    // (resolveIsContractRow returns true only when initial is set AND isCustom
    // is FALSE, so we need isCustom=true here to NOT be a contract row.)
    mockIsCustom.mockReturnValue(true);
    // A fresh mount, as in the app: the detail page keys the form by entry.
    act(() => root.unmount());
    root = createRoot(container);
    render({
      address: VALID_ADDR,
      initial: {
        name: "Existing",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
    });
    expect(
      Array.from(container.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("Remove label"),
      ),
    ).toBe(true);
  });

  it("calls deleteEntry + onDeleted when Remove label is clicked", async () => {
    mockIsCustom.mockReturnValue(true);
    const onDeleted = vi.fn();
    render({
      address: VALID_ADDR,
      initial: {
        name: "Existing",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
      onDeleted,
    });
    await act(async () => {
      clickByText("Remove label");
      // Drain microtasks so the async deleteEntry promise + onDeleted resolve.
      await Promise.resolve();
    });
    expect(mockDeleteEntry).toHaveBeenCalledWith(VALID_ADDR);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("fires onDeletingChange(true) before delete and onDeletingChange(false) after — pins the detail-page latch during in-flight deletes", async () => {
    // Codex round 6 P2: optimistic delete removes `entry` from SWR
    // state, the page's form key flips from `custom:<updatedAt>` →
    // `new`, the form remounts with `deleting=false`, and a quick save
    // typed into it can race the in-flight DELETE. The page latches on
    // formMutating = formSaving || formDeleting; this test pins the
    // contract that the delete callback feeds the latch.
    mockIsCustom.mockReturnValue(true);
    let resolveDelete: () => void = () => undefined;
    mockDeleteEntry.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const onDeletingChange = vi.fn();
    render({
      address: VALID_ADDR,
      initial: {
        name: "Existing",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
      onDeletingChange,
    });

    act(() => {
      clickByText("Remove label");
    });
    expect(onDeletingChange).toHaveBeenCalledWith(
      true,
      expect.any(String),
      expect.any(String),
    );
    expect(onDeletingChange.mock.calls.map((c) => c[0])).toEqual([true]);

    await act(async () => {
      resolveDelete();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onDeletingChange.mock.calls.map((c) => c[0])).toEqual([true, false]);
    const trueCall = onDeletingChange.mock.calls[0]!;
    const falseCall = onDeletingChange.mock.calls[1]!;
    // formId stable across the (true → false) pair
    expect(trueCall[1]).toBe(falseCall[1]);
  });

  it("fires onDeletingChange(false) on delete failure — latch must release even on error", async () => {
    mockIsCustom.mockReturnValue(true);
    mockDeleteEntry.mockRejectedValueOnce(new Error("upstash down"));
    const onDeletingChange = vi.fn();
    render({
      address: VALID_ADDR,
      initial: {
        name: "Existing",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
      onDeletingChange,
    });
    await act(async () => {
      clickByText("Remove label");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onDeletingChange.mock.calls.map((c) => c[0])).toEqual([true, false]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "upstash down",
    );
  });
});
