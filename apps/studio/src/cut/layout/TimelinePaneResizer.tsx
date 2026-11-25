import { type RefObject, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from "react";

export const TIMELINE_HEIGHT_STORAGE_KEY = "chengfeng-videocut:koubo:timeline-height:v1";
const DIVIDER_AND_PADDING = 8;

export function timelineHeightBounds(workspaceHeight: number) {
  const available = Math.max(0, (Number.isFinite(workspaceHeight) ? workspaceHeight : 600) - DIVIDER_AND_PADDING);
  const previewMin = Math.min(180, available * 0.55);
  const max = Math.max(0, Math.min(640, available - previewMin));
  return { min: Math.min(144, max), max };
}

export function fitTimelineHeight(preference: number | null, workspaceHeight: number) {
  const { min, max } = timelineHeightBounds(workspaceHeight);
  const desired = preference !== null && Number.isFinite(preference)
    ? preference : Math.min(360, workspaceHeight * 0.36);
  return Math.min(max, Math.max(min, desired));
}

function readPreference(): number | null {
  try {
    const value = window.localStorage.getItem(TIMELINE_HEIGHT_STORAGE_KEY);
    const parsed = value === null ? NaN : Number(value);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 640 ? parsed : null;
  } catch { return null; }
}

function persistPreference(height: number | null) {
  try {
    if (height === null) window.localStorage.removeItem(TIMELINE_HEIGHT_STORAGE_KEY);
    else window.localStorage.setItem(TIMELINE_HEIGHT_STORAGE_KEY, String(Math.round(height)));
  } catch { /* View preferences must never fall back to project writes. */ }
}

interface DragState {
  pointerId: number;
  startY: number;
  startHeight: number;
  preference: number | null;
  target: HTMLDivElement;
}

export function TimelinePaneResizer({ workspaceRef, onHeightChange, onResizingChange }: {
  workspaceRef: RefObject<HTMLElement | null>;
  onHeightChange: (height: number) => void;
  onResizingChange: (resizing: boolean) => void;
}) {
  const [preference, setPreference] = useState(readPreference);
  const [workspaceHeight, setWorkspaceHeight] = useState(600);
  const drag = useRef<DragState | null>(null);
  const height = fitTimelineHeight(preference, workspaceHeight);
  const currentHeight = useRef(height);
  currentHeight.current = height;
  const bounds = timelineHeightBounds(workspaceHeight);

  const measure = useCallback(() => {
    const measured = workspaceRef.current?.getBoundingClientRect().height;
    return measured && measured > 0 ? measured : Math.max(0, window.innerHeight - 40);
  }, [workspaceRef]);

  useEffect(() => {
    const resize = () => setWorkspaceHeight(measure());
    resize();
    window.addEventListener("resize", resize);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    if (workspaceRef.current) observer?.observe(workspaceRef.current);
    return () => { observer?.disconnect(); window.removeEventListener("resize", resize); };
  }, [measure, workspaceRef]);
  useEffect(() => onHeightChange(height), [height, onHeightChange]);

  const release = useCallback((state: DragState) => {
    if (state.target.hasPointerCapture?.(state.pointerId)) state.target.releasePointerCapture(state.pointerId);
  }, []);
  const cancel = useCallback(() => {
    const previous = drag.current;
    if (!previous) return;
    drag.current = null;
    setPreference(previous.preference);
    onResizingChange(false);
    release(previous);
  }, [onResizingChange, release]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && drag.current) { event.preventDefault(); cancel(); }
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape);
      const previous = drag.current;
      drag.current = null;
      if (previous) release(previous);
    };
  }, [cancel, release]);

  const commit = (next: number) => {
    const clamped = fitTimelineHeight(next, measure());
    currentHeight.current = clamped;
    setPreference(clamped);
    persistPreference(clamped);
  };
  const reset = () => { cancel(); setPreference(null); persistPreference(null); };
  const finish = (event: ReactPointerEvent<HTMLDivElement>) => {
    const previous = drag.current;
    if (!previous || previous.pointerId !== event.pointerId) return;
    drag.current = null;
    // A click must not replace a larger saved preference with the current
    // small-window clamp. Only an actual size change commits a new preference.
    if (currentHeight.current !== previous.startHeight) commit(currentHeight.current);
    onResizingChange(false);
    release(previous);
  };

  return <div
    role="separator" aria-orientation="horizontal" aria-label="调整时间线高度"
    aria-valuemin={Math.round(bounds.min)} aria-valuemax={Math.round(bounds.max)}
    aria-valuenow={Math.round(height)} aria-valuetext={`时间线高度 ${Math.round(height)} 像素`}
    tabIndex={0} className="cf-cut-timeline-resizer" data-testid="timeline-height-resizer"
    title="拖动调整时间线高度；上下方向键微调；双击恢复默认"
    onPointerDown={(event) => {
      if (event.button !== 0 || event.isPrimary === false || drag.current) return;
      event.preventDefault();
      drag.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: height, preference, target: event.currentTarget };
      event.currentTarget.setPointerCapture(event.pointerId);
      onResizingChange(true);
    }}
    onPointerMove={(event) => {
      const previous = drag.current;
      if (!previous || previous.pointerId !== event.pointerId) return;
      event.preventDefault();
      const next = fitTimelineHeight(previous.startHeight + previous.startY - event.clientY, measure());
      currentHeight.current = next;
      setPreference(next);
    }}
    onPointerUp={finish}
    onPointerCancel={event => { if (drag.current?.pointerId === event.pointerId) cancel(); }}
    onLostPointerCapture={event => { if (drag.current?.pointerId === event.pointerId) cancel(); }}
    onDoubleClick={reset}
    onKeyDown={(event) => {
      if (event.key === "Escape") { cancel(); return; }
      // Pointer gestures are one transaction; keys must not persist an
      // intermediate height that Escape would only undo visually.
      if (drag.current) { event.preventDefault(); return; }
      if (event.key === "Enter") { event.preventDefault(); reset(); return; }
      const delta = event.key === "ArrowUp" ? 16 : event.key === "ArrowDown" ? -16
        : event.key === "PageUp" ? 48 : event.key === "PageDown" ? -48 : null;
      const next = event.key === "Home" ? bounds.min : event.key === "End" ? bounds.max
        : delta === null ? null : height + delta;
      if (next === null) return;
      event.preventDefault();
      commit(next);
    }}
  />;
}
