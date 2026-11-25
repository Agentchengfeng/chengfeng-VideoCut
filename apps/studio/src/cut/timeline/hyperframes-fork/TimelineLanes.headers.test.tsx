// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TimelineLanes } from "./TimelineLanes";
import type { TimelineLaneBaseProps } from "./TimelineTypes";
import { GUTTER, TRACKS_LEFT_PAD } from "./timelineLayout";
import { defaultTimelineTheme } from "./timelineTheme";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); root = null; document.body.replaceChildren(); });

function setup() {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const seek = vi.fn();
  const props: TimelineLaneBaseProps = {
    segments: [{
      id: "segment-1", index: 0, start: 1, duration: 2,
      label: "口播片段", audioLabel: "口播原声", title: "同一片段的音画",
      selected: false, hovered: false, dragging: false, trimming: false, active: false,
      videoContent: null, audioContent: null,
    }],
    visualLayers: [{ id: "visual-1", label: "动画", start: 1, duration: 2 }],
    insertClips: [{ id: "insert-1", label: "对比画面", start: 1, duration: 2, active: false }],
    pixelsPerSecond: 40, displayContentWidth: 800,
    trackRef: { current: null }, theme: defaultTimelineTheme,
    onSegmentHover: vi.fn(), onSegmentPointerDown: vi.fn(),
    onSegmentClick: vi.fn(), onSegmentFocus: vi.fn(), onSegmentResizeStart: vi.fn(),
  };
  act(() => root!.render(<div onPointerDown={seek}><TimelineLanes {...props} /></div>));
  return { host, seek, props };
}

it("shows readable names for the real projected track types instead of icon-only headers", () => {
  const { host } = setup();
  const heads = [...host.querySelectorAll<HTMLElement>("[data-timeline-track-head]")];
  expect(heads.map(head => head.textContent)).toEqual(["插入视频", "插入原声", "口播", "原声", "画面"]);
  for (const head of heads) {
    expect(head.style.width).toBe(`${GUTTER}px`);
    expect(head.style.boxSizing).toBe("border-box");
    expect(head.querySelector("button")).toBeNull();
    expect(head.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    const spacer = head.nextElementSibling as HTMLElement;
    expect(spacer.style.width).toBe(`${TRACKS_LEFT_PAD}px`);
    expect((spacer.nextElementSibling as HTMLElement).style.width).toBe("800px");
  }
});

it("does not seek or edit when a track label is pressed", () => {
  const { host, seek, props } = setup();
  act(() => host.querySelector('[data-timeline-track-head="口播"] span')!
    .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  expect(seek).not.toHaveBeenCalled();
  expect(props.onSegmentPointerDown).not.toHaveBeenCalled();
});

it("preserves time-relative clip positions and exposes visual identity to shared selection", () => {
  const { host } = setup();
  const video = host.querySelector<HTMLElement>('[data-edl-segment-id="segment-1"]')!;
  const sound = host.querySelector<HTMLElement>('[data-linked-segment-id="segment-1"]')!;
  const visual = host.querySelector<HTMLElement>('[data-visual-layer-id="visual-1"]')!;
  const inserted = host.querySelector<HTMLElement>('[data-insert-clip-id="insert-1"]')!;
  for (const clip of [video, sound, visual, inserted]) {
    expect(clip.style.left).toBe("40px");
    expect(clip.style.width).toBe("80px");
  }
});
