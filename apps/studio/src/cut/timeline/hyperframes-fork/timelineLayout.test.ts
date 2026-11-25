import { describe, expect, it } from "vitest";
import {
  EMPTY_TIMELINE_EXTENT_S,
  GUTTER,
  PLAYHEAD_HEAD_W,
  TRACK_H,
  TRACKS_LEFT_PAD,
  getTimelineDisplayContentWidth,
  getTimelineFitPps,
  getTimelinePlayheadLeft,
  getTimelineRowTop,
  resolveTimelineAssetDrop,
} from "./timelineLayout";

const usableWidth = (width: number) => width - GUTTER - TRACKS_LEFT_PAD - 2;

describe("real-duration Fit geometry", () => {
  it.each([0.1, 0.5, 4, 10, 60, 100, 7200])("fits a %s second composition without a 60 second floor", duration => {
    const viewportWidth = 800;
    const pps = getTimelineFitPps(viewportWidth, duration);
    const trackContentWidth = duration * pps;
    expect(trackContentWidth).toBeCloseTo(usableWidth(viewportWidth), 8);
    const displayed = getTimelineDisplayContentWidth({ trackContentWidth, viewportWidth, pps });
    expect(displayed).toBeCloseTo(trackContentWidth, 8);
    expect(GUTTER + TRACKS_LEFT_PAD + displayed).toBeCloseTo(viewportWidth - 2, 8);
  });

  it("recomputes Fit when the viewport changes while the EDL duration stays unchanged", () => {
    const document = Object.freeze({ duration: 4 });
    const pps = [360, 800, 1200, 480].map(viewportWidth => {
      const nextPps = getTimelineFitPps(viewportWidth, document.duration);
      expect(document.duration * nextPps).toBeCloseTo(usableWidth(viewportWidth), 8);
      expect(getTimelineDisplayContentWidth({
        trackContentWidth: document.duration * nextPps, viewportWidth, pps: nextPps,
      })).toBeCloseTo(usableWidth(viewportWidth), 8);
      return nextPps;
    });
    expect(pps[0]).toBeLessThan(pps[1]!);
    expect(pps[1]).toBeLessThan(pps[2]!);
    expect(pps[3]).toBeLessThan(pps[2]!);
    expect(document.duration).toBe(4);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "uses a finite view-only fallback for an empty or invalid duration: %s", duration => {
      expect(getTimelineFitPps(800, duration)).toBeCloseTo(usableWidth(800) / EMPTY_TIMELINE_EXTENT_S);
    },
  );

  it.each([0, -1, GUTTER + TRACKS_LEFT_PAD, GUTTER + TRACKS_LEFT_PAD + 1,
    GUTTER + TRACKS_LEFT_PAD + 2, Number.NaN, Number.POSITIVE_INFINITY])(
    "has a positive finite scale before a usable viewport exists: %s", width => {
      expect(getTimelineFitPps(width, 4)).toBe(100);
    },
  );

  it("does not create infinite geometry from a positive subnormal duration", () => {
    expect(getTimelineFitPps(800, Number.MIN_VALUE)).toBe(100);
  });
});

describe("display extent is not an EDL duration", () => {
  it("covers the viewport when manually zoomed out, without a seconds-based floor", () => {
    expect(getTimelineDisplayContentWidth({ trackContentWidth: 40, viewportWidth: 800, pps: 10 }))
      .toBe(usableWidth(800));
  });

  it("can extend to real content, a drag or a resize without a fixed 60 second canvas", () => {
    const base = { trackContentWidth: 400, viewportWidth: 800, pps: 100 };
    expect(getTimelineDisplayContentWidth({ ...base, trackContentWidth: 2400 })).toBe(2400);
    expect(getTimelineDisplayContentWidth({ ...base, dragGhostEndPx: 1500 })).toBe(1500);
    expect(getTimelineDisplayContentWidth({ ...base, resizeGhostEndPx: 1800 })).toBe(1800);
    expect(base.trackContentWidth).toBe(400);
  });

  it("ignores invalid sizes and never emits negative or infinite DOM widths", () => {
    expect(getTimelineDisplayContentWidth({
      trackContentWidth: Number.NaN, viewportWidth: 800, pps: Number.NaN,
      dragGhostEndPx: Number.POSITIVE_INFINITY, resizeGhostEndPx: -3,
    })).toBe(usableWidth(800));
    expect(getTimelineDisplayContentWidth({
      trackContentWidth: Number.POSITIVE_INFINITY, viewportWidth: -1, pps: -10,
      dragGhostEndPx: Number.NaN,
    })).toBe(0);
  });
});

describe("shared named-gutter pointer geometry", () => {
  it.each([4, 100, 7200])("keeps the playhead center and drop position aligned at Fit for %s seconds", duration => {
    const pps = getTimelineFitPps(800, duration);
    const time = duration / 4;
    const rectLeft = 20;
    const scrollLeft = 15;
    const rectTop = 40;
    const scrollTop = 12;
    const playheadCenter = getTimelinePlayheadLeft(time, pps) + PLAYHEAD_HEAD_W / 2;
    expect(playheadCenter).toBeCloseTo(GUTTER + TRACKS_LEFT_PAD + time * pps);
    expect(resolveTimelineAssetDrop({
      rectLeft, rectTop, scrollLeft, scrollTop, pixelsPerSecond: pps,
      duration, trackHeight: TRACK_H, trackOrder: [3, 5, 7],
    }, rectLeft - scrollLeft + playheadCenter,
    rectTop - scrollTop + getTimelineRowTop(1) + TRACK_H / 2))
      .toEqual({ start: time, track: 5 });
  });

  it("clamps pointer drops outside the timeline, not the width of the header", () => {
    const input = {
      rectLeft: 0, rectTop: 0, scrollLeft: 0, scrollTop: 0,
      pixelsPerSecond: getTimelineFitPps(800, 4), duration: 4,
      trackHeight: TRACK_H, trackOrder: [0],
    };
    expect(resolveTimelineAssetDrop(input, GUTTER / 2, getTimelineRowTop(0)).start).toBe(0);
    expect(resolveTimelineAssetDrop(input, 2000, getTimelineRowTop(0)).start).toBe(4);
  });
});
