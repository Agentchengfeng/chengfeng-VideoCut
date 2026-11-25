// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimelinePaneResizer, TIMELINE_HEIGHT_STORAGE_KEY, fitTimelineHeight, timelineHeightBounds } from "./TimelinePaneResizer";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let observed: (() => void) | undefined;
let workspaceHeight = 800;
const originalObserver = globalThis.ResizeObserver;
function Harness() {
  const ref = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(0);
  const [resizing, setResizing] = useState(false);
  return <section ref={element => {
    ref.current = element;
    if (element) element.getBoundingClientRect = () => ({ height: workspaceHeight }) as DOMRect;
  }} data-height={height} data-resizing={resizing}>
    <TimelinePaneResizer workspaceRef={ref} onHeightChange={setHeight} onResizingChange={setResizing} />
  </section>;
}
const roots: Array<ReturnType<typeof createRoot>> = [];
function render() {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  act(() => root.render(<Harness />));
  const separator = host.querySelector<HTMLDivElement>('[role="separator"]')!;
  const workspace = host.querySelector("section")!;
  Object.assign(separator, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
  return { host, separator, workspace };
}
function pointer(target: Element, type: string, y: number, pointerId = 1, button = 0) {
  act(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, clientY: y, button, isPrimary: true })));
}
function press(target: Element, key: string) {
  act(() => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key })));
}
beforeEach(() => {
  window.localStorage.clear(); workspaceHeight = 800;
  globalThis.ResizeObserver = class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren(); globalThis.ResizeObserver = originalObserver; vi.restoreAllMocks();
});

describe("TimelinePaneResizer", () => {
  it("bounds short windows without consuming the preview and uses content-independent defaults", () => {
    expect(timelineHeightBounds(800)).toEqual({ min: 144, max: 612 });
    expect(fitTimelineHeight(null, 800)).toBe(288);
    expect(fitTimelineHeight(640, 300)).toBeCloseTo(131.4);
    expect(timelineHeightBounds(0)).toEqual({ min: 0, max: 0 });
    expect(fitTimelineHeight(null, 0)).toBe(0);
  });
  it("persists primary pointer changes only at finish; unrelated pointers do nothing", () => {
    const { separator, workspace } = render();
    pointer(separator, "pointerdown", 500, 1, 2);
    expect(workspace.getAttribute("data-resizing")).toBe("false");
    pointer(separator, "pointerdown", 500);
    pointer(separator, "pointermove", 350, 2);
    expect(separator.getAttribute("aria-valuenow")).toBe("288");
    pointer(separator, "pointermove", 450);
    expect(separator.getAttribute("aria-valuenow")).toBe("338");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
    pointer(separator, "pointerup", 450);
    expect(workspace.getAttribute("data-resizing")).toBe("false");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBe("338");
    expect(render().separator.getAttribute("aria-valuenow")).toBe("338");
  });
  it.each(["pointercancel", "lostpointercapture", "Escape", "blur"])("cancels %s without storing partial drag", (reason) => {
    const { separator } = render();
    pointer(separator, "pointerdown", 500); pointer(separator, "pointermove", 400);
    if (reason === "Escape") press(separator, reason);
    else if (reason === "blur") act(() => window.dispatchEvent(new Event("blur")));
    else pointer(separator, reason, 400);
    expect(separator.getAttribute("aria-valuenow")).toBe("288");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
  });
  it("supports keys and reset, clamps on resize without erasing the preferred height", () => {
    window.localStorage.setItem(TIMELINE_HEIGHT_STORAGE_KEY, "500");
    const { separator } = render();
    press(separator, "ArrowUp"); expect(separator.getAttribute("aria-valuenow")).toBe("516");
    workspaceHeight = 300; act(() => observed?.());
    expect(separator.getAttribute("aria-valuenow")).toBe("131");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBe("516");
    workspaceHeight = 800; act(() => observed?.());
    expect(separator.getAttribute("aria-valuenow")).toBe("516");
    press(separator, "Home"); expect(separator.getAttribute("aria-valuenow")).toBe("144");
    press(separator, "End"); expect(separator.getAttribute("aria-valuenow")).toBe("612");
    act(() => separator.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(separator.getAttribute("aria-valuenow")).toBe("288");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
    press(separator, "ArrowDown"); press(separator, "Enter");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
  });
  it("ignores corrupt storage and tolerates unavailable local storage", () => {
    window.localStorage.setItem(TIMELINE_HEIGHT_STORAGE_KEY, "oops");
    const { separator } = render();
    expect(separator.getAttribute("aria-valuenow")).toBe("288");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    press(separator, "ArrowUp"); expect(separator.getAttribute("aria-valuenow")).toBe("304");
  });
  it("ignores another pointer's cancellation and never persists keyboard changes mid-drag", () => {
    const { separator } = render();
    pointer(separator, "pointerdown", 500); pointer(separator, "pointermove", 400);
    pointer(separator, "pointercancel", 400, 2);
    pointer(separator, "lostpointercapture", 400, 2);
    expect(separator.getAttribute("aria-valuenow")).toBe("388");
    press(separator, "ArrowUp");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
    press(separator, "Escape");
    expect(separator.getAttribute("aria-valuenow")).toBe("288");
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBeNull();
  });
  it("does not overwrite the large-window preference on a click without dragging", () => {
    window.localStorage.setItem(TIMELINE_HEIGHT_STORAGE_KEY, "612");
    workspaceHeight = 300;
    const { separator } = render();
    pointer(separator, "pointerdown", 150); pointer(separator, "pointerup", 150);
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY)).toBe("612");
    workspaceHeight = 800; act(() => observed?.());
    expect(separator.getAttribute("aria-valuenow")).toBe("612");
  });
});
