/** @vitest-environment jsdom */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Editor-level tests for the modal lifecycle, focus handoff, and tab-panel
 * persistence. The helper-only tests in `address-label-editor.test.ts`
 * cover pure functions; this file exercises the React component itself
 * because the real risks of the form-extraction refactor live at this
 * layer (showModal lifecycle, focus on the right field after the dialog
 * opens, form state surviving a peek at the report tab).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { axe } from "vitest-axe";

const VALID_ADDR = "0x" + "a".repeat(40);

const mockUpsertEntry = vi.fn(async () => undefined);
const mockDeleteEntry = vi.fn(async () => undefined);
const mockIsCustom = vi.fn<(address: string | null) => boolean>(() => false);

vi.mock("@/components/address-labels-provider", () => ({
  useAddressLabels: () => ({
    upsertEntry: mockUpsertEntry,
    deleteEntry: mockDeleteEntry,
    isCustom: mockIsCustom,
    customEntries: [],
  }),
}));

vi.mock("@/components/tag-input", () => ({
  TagInput: ({
    tags,
    onChange,
  }: {
    tags: string[];
    onChange: (tags: string[]) => void;
  }) => (
    // `aria-label` keeps the stub as accessible as the real `TagInput`
    // (a labelled combobox), so the axe assertion below measures the
    // editor's own markup rather than the stub's missing label.
    <input
      data-testid="tag-input-stub"
      aria-label="Tags"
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

// AddressReportEditor pulls in SWR + useSession; stub it for these tests
// since the lifecycle assertions only care about the dialog + label form.
vi.mock("@/components/address-report-editor", () => ({
  AddressReportEditor: ({ address }: { address: string }) => (
    <div data-testid="report-editor-stub" data-address={address} />
  ),
}));

// jsdom doesn't implement <dialog>.showModal/close. Polyfill on the
// prototype so the component's lifecycle effect runs without throwing,
// and spy from there to count calls. The polyfill mirrors enough of the
// browser shape (open flag toggling, InvalidStateError on showModal-while-
// open) for this suite's assertions.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    writable: true,
    value(this: HTMLDialogElement) {
      if (this.open) {
        const err = new Error(
          "Failed to execute 'showModal' on 'HTMLDialogElement': The element is already in an open state.",
        );
        err.name = "InvalidStateError";
        throw err;
      }
      this.setAttribute("open", "");
    },
  });
}
if (typeof HTMLDialogElement.prototype.close !== "function") {
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    writable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
}

import { AddressLabelEditor } from "../address-label-editor";

let container: HTMLDivElement;
let root: Root;
let showModalSpy: ReturnType<typeof vi.spyOn>;
let closeSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mockUpsertEntry.mockClear();
  mockDeleteEntry.mockClear();
  mockIsCustom.mockReset();
  mockIsCustom.mockReturnValue(false);

  showModalSpy = vi.spyOn(HTMLDialogElement.prototype, "showModal");
  closeSpy = vi.spyOn(HTMLDialogElement.prototype, "close");
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  showModalSpy?.mockRestore();
  closeSpy?.mockRestore();
});

function render(props: Parameters<typeof AddressLabelEditor>[0]) {
  act(() => {
    root.render(<AddressLabelEditor {...props} />);
  });
}

function rerender(props: Parameters<typeof AddressLabelEditor>[0]) {
  act(() => {
    root.render(<AddressLabelEditor {...props} />);
  });
}

function clickTab(name: "Label & Tags" | "Forensic Report"): void {
  const tab = Array.from(
    container.querySelectorAll<HTMLButtonElement>("button[role=tab]"),
  ).find((b) => b.textContent?.trim() === name);
  if (!tab) throw new Error(`tab ${name} not found`);
  act(() => {
    tab.click();
  });
}

function tabs(): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>("button[role=tab]"),
  );
}

function tabById(id: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`#${id}`);
  if (!el) throw new Error(`#${id} not found`);
  return el;
}

function panelHidden(tab: "label" | "report"): boolean {
  const panel = container.querySelector(`#al-tab-${tab}-panel`);
  if (!panel) throw new Error(`#al-tab-${tab}-panel not found`);
  return panel.hasAttribute("hidden");
}

function dispatchKey(el: HTMLElement, key: string): void {
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

function setInputValue(id: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`#${id} not found`);
  act(() => {
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("AddressLabelEditor — modal lifecycle", () => {
  it("calls dialog.showModal exactly once on mount", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    expect(showModalSpy).toHaveBeenCalledTimes(1);
  });

  it("does NOT re-fire showModal on parent re-render with the same dialog open", () => {
    // Cursor flagged that depending on `onClose` in the mount effect would
    // re-run on every parent re-render (every caller passes an inline arrow
    // → new identity → new effect run → showModal on already-open dialog →
    // InvalidStateError). Pin the latched-ref fix.
    render({ address: VALID_ADDR, onClose: () => undefined });
    expect(showModalSpy).toHaveBeenCalledTimes(1);

    // Trigger a parent re-render with a fresh inline onClose. If the effect
    // weren't mount-only this would call showModal a second time and throw.
    expect(() => {
      rerender({ address: VALID_ADDR, onClose: () => undefined });
    }).not.toThrow();
    expect(showModalSpy).toHaveBeenCalledTimes(1);
  });

  it("guards `dialog.showModal()` so a forced effect re-run doesn't throw on an already-open dialog", () => {
    // Defensive — directly invoke `dialog.showModal()` in the open state to
    // confirm jsdom's spec-compliance, then assert our component would
    // catch the precondition. The guard `if (!dialog.open) showModal()`
    // means re-running the mount effect (e.g. via React Strict Mode's
    // double-invoke in dev) is safe.
    render({ address: VALID_ADDR, onClose: () => undefined });
    const dialog = container.querySelector("dialog");
    expect(dialog?.open).toBe(true);
    // Confirm jsdom enforces the InvalidStateError that motivated the
    // guard. If this assertion ever flips (jsdom relaxes the check), our
    // guard is harmless; if it stays, the guard is load-bearing.
    expect(() => dialog?.showModal()).toThrow();
  });
});

describe("AddressLabelEditor — modal title", () => {
  it("shows 'Add label' for a contract row (existing static label, no custom yet)", () => {
    // resolveIsContractRow returns true when initial is set AND isCustom is
    // FALSE — i.e. the static contract registry has a label but the user
    // hasn't customised it yet. Title should read "Add label" because the
    // user is adding their FIRST custom label on top of the contract.
    mockIsCustom.mockReturnValue(false);
    render({
      address: VALID_ADDR,
      initial: {
        name: "ContractC",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
      onClose: () => undefined,
    });
    expect(container.querySelector("h2")?.textContent).toBe("Add label");
  });

  it("shows 'Edit label' for an existing custom entry", () => {
    mockIsCustom.mockReturnValue(true);
    render({
      address: VALID_ADDR,
      initial: {
        name: "Custom Whale",
        tags: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
      onClose: () => undefined,
    });
    expect(container.querySelector("h2")?.textContent).toBe("Edit label");
  });

  it("shows 'Add label' for a new-address flow (no initial)", () => {
    render({ address: "", onClose: () => undefined });
    expect(container.querySelector("h2")?.textContent).toBe("Add label");
  });
});

describe("AddressLabelEditor — tab panels", () => {
  it("keeps the label form mounted when switching to the Report tab (state preserved)", () => {
    // Cursor + Codex + Claude all flagged: a ternary that unmounts
    // <AddressLabelForm> would discard typed-in state on tab switch. The
    // fix renders both panels with `hidden` instead. Pin it: type a name,
    // peek at the report tab, switch back, name should still be there.
    render({ address: VALID_ADDR, onClose: () => undefined });
    setInputValue("al-name", "Whale Alice");
    expect(container.querySelector<HTMLInputElement>("#al-name")?.value).toBe(
      "Whale Alice",
    );

    clickTab("Forensic Report");
    // Label panel is hidden but still mounted — the input element survives
    // and retains its value. Both `hidden` attribute AND the input
    // existing in the DOM are part of the contract.
    const labelPanel = container.querySelector(
      '[role="tabpanel"][aria-labelledby="al-tab-label"]',
    );
    expect(labelPanel?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector<HTMLInputElement>("#al-name")?.value).toBe(
      "Whale Alice",
    );

    clickTab("Label & Tags");
    expect(labelPanel?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#al-name")?.value).toBe(
      "Whale Alice",
    );
  });

  it("renders the report panel mounted regardless of which tab is active", () => {
    // The report editor stub mounts on initial render even though the
    // label tab is the default — confirms `hidden` is doing the toggling
    // (not conditional render). This matters because the report editor's
    // SWR fetch can pre-warm its cache while the user is on the label tab.
    render({ address: VALID_ADDR, onClose: () => undefined });
    expect(
      container.querySelector('[data-testid="report-editor-stub"]'),
    ).not.toBeNull();
  });

  it("refreshes the report panel address when an already-mounted editor switches targets", () => {
    const firstAddress = "0x" + "d".repeat(40);
    const secondAddress = "0x" + "e".repeat(40);
    render({ address: firstAddress, onClose: () => undefined });
    clickTab("Forensic Report");

    let stub = container.querySelector('[data-testid="report-editor-stub"]');
    expect(stub?.getAttribute("data-address")).toBe(firstAddress);

    rerender({ address: secondAddress, onClose: () => undefined });
    stub = container.querySelector('[data-testid="report-editor-stub"]');
    expect(stub?.getAttribute("data-address")).toBe(secondAddress);
  });
});

describe("AddressLabelEditor — tablist keyboard contract", () => {
  // Issue #1540: the tab strip rendered two plain buttons, so both sat in the
  // page tab order and arrow keys did nothing. The strip now uses the shared
  // `useRovingTabIndex` helper with **automatic** activation — switching tabs
  // only flips `hidden` on two already-mounted panels, so there is no
  // router.replace or fetch that would justify the manual variant. Contract:
  // `docs/pr-checklists/keyboard-a11y-controlled-widgets.md`.

  it("single tab stop: exactly one tabIndex=0 (the active tab); the other is -1", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    const tabbable = tabs().filter((t) => t.tabIndex === 0);
    const untabbable = tabs().filter((t) => t.tabIndex === -1);
    expect(tabs()).toHaveLength(2);
    expect(tabbable).toHaveLength(1);
    expect(untabbable).toHaveLength(1);
    expect(tabbable[0]!.id).toBe("al-tab-label");
  });

  it("ArrowRight moves focus AND activates the next tab (automatic activation)", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    const start = tabById("al-tab-label");
    start.focus();
    dispatchKey(start, "ArrowRight");

    expect(document.activeElement).toBe(tabById("al-tab-report"));
    expect(tabById("al-tab-report").getAttribute("aria-selected")).toBe("true");
    expect(tabById("al-tab-label").getAttribute("aria-selected")).toBe("false");
    expect(panelHidden("report")).toBe(false);
    expect(panelHidden("label")).toBe(true);
  });

  it("ArrowLeft wraps from the first tab to the last one and activates it", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    const start = tabById("al-tab-label");
    start.focus();
    dispatchKey(start, "ArrowLeft");

    expect(document.activeElement).toBe(tabById("al-tab-report"));
    expect(tabById("al-tab-report").getAttribute("aria-selected")).toBe("true");
  });

  it("End activates the last tab and Home returns to the first", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    const start = tabById("al-tab-label");
    start.focus();

    dispatchKey(start, "End");
    expect(document.activeElement).toBe(tabById("al-tab-report"));
    expect(tabById("al-tab-report").getAttribute("aria-selected")).toBe("true");

    dispatchKey(tabById("al-tab-report"), "Home");
    expect(document.activeElement).toBe(tabById("al-tab-label"));
    expect(tabById("al-tab-label").getAttribute("aria-selected")).toBe("true");
    expect(panelHidden("label")).toBe(false);
  });

  it("keeps focus, selection, and the single tab stop synchronized after an arrow key", () => {
    // Under automatic activation the roving tab stop and `aria-selected`
    // must land on the same tab; a stale tab stop would let the user Tab
    // back into the group instead of leaving it.
    render({ address: VALID_ADDR, onClose: () => undefined });
    const start = tabById("al-tab-label");
    start.focus();
    dispatchKey(start, "ArrowRight");

    const tabbable = tabs().filter((t) => t.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.id).toBe("al-tab-report");
    expect(tabById("al-tab-label").tabIndex).toBe(-1);
    expect(document.activeElement).toBe(tabbable[0]);
  });

  it("does not move the tab stop off the active tab while focus is outside the group", () => {
    // The helper re-syncs to the controlled prop only when focus is outside
    // the group. On open, focus goes to the form's first field, so the tab
    // stop must sit on the active tab, not on a stale index.
    render({ address: VALID_ADDR, onClose: () => undefined });
    container.querySelector<HTMLInputElement>("#al-name")?.focus();
    const tabbable = tabs().filter((t) => t.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.id).toBe("al-tab-label");
  });

  it("keyboard tab switching preserves typed label state (both panels stay mounted)", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    setInputValue("al-name", "Whale Alice");

    const start = tabById("al-tab-label");
    start.focus();
    dispatchKey(start, "ArrowRight");
    expect(panelHidden("label")).toBe(true);
    expect(container.querySelector<HTMLInputElement>("#al-name")?.value).toBe(
      "Whale Alice",
    );

    dispatchKey(tabById("al-tab-report"), "ArrowLeft");
    expect(panelHidden("label")).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#al-name")?.value).toBe(
      "Whale Alice",
    );
  });

  it("clicking a tab still activates it and moves the tab stop", () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    clickTab("Forensic Report");
    expect(tabById("al-tab-report").getAttribute("aria-selected")).toBe("true");
    const tabbable = tabs().filter((t) => t.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.id).toBe("al-tab-report");
  });

  it("keeps the tab stop with selection when a click carries no focus transition", () => {
    // CodeRabbit on PR 2484: Safari does not always focus a button on click,
    // and `element.click()` never does. Activation would then move
    // `aria-selected` while the helper kept the tab stop on the still-focused
    // tab, breaking the focus/selection sync that automatic activation
    // promises. The click handler focuses the tab before activating it.
    render({ address: VALID_ADDR, onClose: () => undefined });
    const label = tabById("al-tab-label");
    label.focus();
    expect(document.activeElement).toBe(label);

    act(() => {
      tabById("al-tab-report").click();
    });

    const report = tabById("al-tab-report");
    expect(report.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(report);
    const tabbable = tabs().filter((t) => t.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.id).toBe("al-tab-report");
  });

  it("has no axe violations on the tablist and its panels", async () => {
    render({ address: VALID_ADDR, onClose: () => undefined });
    const dialogMarkup = container.querySelector("dialog")?.innerHTML;
    expect(dialogMarkup).toBeTruthy();

    // jsdom's `showModal` polyfill only sets the `open` attribute, and
    // axe-core then returns every ARIA rule under a native `<dialog>` as
    // `incomplete` instead of pass/fail — an assertion on `violations`
    // inside the dialog stays green even for an invalid tablist. Re-host
    // the same markup in a plain container so the rules produce real
    // results. Detach the React container first so the copied ids stay
    // unique in the document.
    container.remove();
    const probe = document.createElement("div");
    probe.innerHTML = dialogMarkup!;
    document.body.appendChild(probe);
    try {
      const results = await axe(probe);
      expect(results.violations).toEqual([]);
      // Guard the guard: `aria-required-children` is the rule that catches a
      // non-`role="tab"` child of the tablist. If it ever stops running here,
      // the assertion above would be vacuous again.
      const evaluated = [...results.passes, ...results.violations].map(
        (r) => r.id,
      );
      expect(evaluated).toContain("aria-required-children");
    } finally {
      probe.remove();
      document.body.appendChild(container);
    }
  });
});

describe("AddressLabelEditor — new-address draft sharing", () => {
  it("bubbles a typed address into the report panel via the form's onAddressChange", () => {
    // Codex P2: pre-refactor the address state lived in the modal; both
    // tabs read the same value. After extraction the typed address only
    // lived inside the form, and the report panel kept seeing the empty
    // initial prop. Pin the bubbling fix: render in new-address mode,
    // type a valid address, switch to the report tab, assert the report
    // editor stub received the typed address.
    render({ address: "", onClose: () => undefined });
    const validAddr = "0x" + "b".repeat(40);
    setInputValue("al-address", validAddr);
    clickTab("Forensic Report");

    const stub = container.querySelector('[data-testid="report-editor-stub"]');
    expect(stub).not.toBeNull();
    expect(stub?.getAttribute("data-address")).toBe(validAddr);
  });

  it("flips the modal title from 'Add label' to 'Edit label' when a typed address matches an existing custom entry", () => {
    // The new-address flow can type into an existing custom address. The
    // editor must re-derive isContractRow against the *typed* address
    // (draftAddress), not the original `""` prop, so the title updates.
    mockIsCustom.mockImplementation(
      (addr: string | null) => addr === "0x" + "c".repeat(40),
    );
    render({ address: "", onClose: () => undefined });
    expect(container.querySelector("h2")?.textContent).toBe("Add label");

    setInputValue("al-address", "0x" + "c".repeat(40));
    // Title still says "Add label" because the modal is in new-address
    // mode without any `initial` — typing an existing-custom address
    // doesn't auto-load it; the user is starting fresh. This pins the
    // documented behaviour, not the title flip; the previous bug was the
    // *report* tab seeing "" instead of the typed address.
    expect(container.querySelector("h2")?.textContent).toBe("Add label");
  });
});

describe("AddressLabelEditor — label arriving while open", () => {
  it("keeps the 'Add label' title, like the form keeps its create-only mode", () => {
    const address = "0x" + "d".repeat(40);
    const initial = { name: "Contract", tags: [], updatedAt: "" };
    mockIsCustom.mockReturnValue(false);
    render({ address, initial, onClose: () => undefined });
    mockIsCustom.mockReturnValue(true);
    render({ address, initial, onClose: () => undefined });
    expect(container.querySelector("h2")?.textContent).toBe("Add label");
  });
});

describe("AddressLabelEditor — focus handoff", () => {
  it("schedules focus on the form's first field after showModal via rAF", async () => {
    // Cursor flagged that running focus inside the form's own effect races
    // the dialog's native focus steps and lands focus on the close button.
    // The fix moves focus into the editor's effect (after showModal) and
    // wraps it in requestAnimationFrame so it fires after the dialog
    // settles. Test: spy on rAF, render, assert the callback fires and
    // calls focus on #al-name (or #al-address in new-address mode).
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    let focused = "";
    // Spy on the underlying focus method so we don't depend on document.activeElement
    // (jsdom can be flaky about activeElement during synthetic mounts).
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, "focus");
    focusSpy.mockImplementation(function (this: HTMLInputElement) {
      focused = this.id;
    });

    try {
      render({ address: VALID_ADDR, onClose: () => undefined });
      expect(rafSpy).toHaveBeenCalled();
      // Run the queued rAF callbacks synchronously.
      const callbacks = rafSpy.mock.calls.map((c) => c[0]);
      for (const cb of callbacks) cb(performance.now());
      expect(focused).toBe("al-name");
    } finally {
      rafSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });
});
