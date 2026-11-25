import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditListDocument, MarkersDocument, TimelineMarker } from "@video-workbench/core";
import { subscribeProjectFileChanges } from "../../product/projectEvents";
import { useRuntimeProtection } from "../../runtime/useRuntimeProtection";
import { isMarkersChange } from "../markers/MarkerTrack";
import { buildTimelineFrameUrl, requestTimelineFrameBlob } from "../timeline/timelineMedia";
import "./frames.css";

/**
 * 画面: the cut, one tile every couple of seconds, each with room to say what is
 * wrong at that moment.
 *
 * A note is a timeline marker. That keeps one place for "something at this time":
 * the marker lane shows it, `workbench markers-get` hands it to an Agent, and a
 *剪映 export carries it. Tiles only own the markers whose id starts with
 * `frame-`; anything else in the window is shown read-only so a flag dropped on
 * the timeline is not missed here.
 */

export const FRAME_NOTE_PREFIX = "frame-";
const LABEL_MAX = 80;
export const FRAME_NOTE_MAX = 500;
const MAX_TILES = 150;
const THUMB_WIDTH = 224;

/** Two seconds a tile; a long cut widens the step so the list stays bounded. */
export function frameStep(duration: number): number {
  if (!(duration > 0)) return 2;
  return Math.max(2, Math.ceil(duration / MAX_TILES));
}

export function frameTimes(duration: number): number[] {
  const step = frameStep(duration);
  const times: number[] = [];
  for (let index = 0; index * step < duration - 1e-6; index += 1) {
    times.push(Math.round(index * step * 1000) / 1000);
  }
  return times;
}

/** Where a cut time lives in its source, or null when that source has no picture. */
export function frameSourceAt(
  document: EditListDocument | null,
  time: number,
): { source: string; time: number } | null {
  if (!document) return null;
  const segment = document.segments.find((candidate) =>
    time >= candidate.timelineStart - 1e-6
    && time < candidate.timelineStart + (candidate.sourceEnd - candidate.sourceStart) / candidate.playbackRate
  );
  if (!segment) return null;
  const kind = document.sources?.find((source) => source.path === segment.source)?.mediaKind;
  const isVideo = kind ? kind === "video" : /\.(mp4|mov|m4v|webm)$/i.test(segment.source);
  if (!isVideo) return null;
  return {
    source: segment.source,
    time: segment.sourceStart + Math.max(0, time - segment.timelineStart) * segment.playbackRate,
  };
}

/** The first line becomes the marker name the timeline shows; the whole text is kept as its note. */
export function noteToMarker(id: string, start: number, text: string): TimelineMarker | null {
  const clean = text.trim().slice(0, FRAME_NOTE_MAX);
  if (!clean) return null;
  const firstLine = clean.split(/\r?\n/)[0]!.trim();
  const label = firstLine.slice(0, LABEL_MAX).trim() || "画面问题";
  return { id, start, duration: 0, label, ...(clean !== label ? { note: clean } : {}) };
}

export function markerText(marker: TimelineMarker): string {
  return marker.note ?? marker.label;
}

export function formatFrameTime(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

interface MarkersState {
  revision: string | null;
  editRevision: string;
  duration: number;
  stale: boolean;
  document: MarkersDocument;
}

async function request(url: string, init?: RequestInit): Promise<MarkersState> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(response.status === 409
      ? "备注已被别处修改，已重新载入；请再保存一次"
      : body?.error?.message ?? `备注请求失败 ${response.status}`);
  }
  // An older Runtime without the markers route answers with something else; say so instead of crashing the panel.
  if (!body || !Array.isArray(body.document?.markers)) throw new Error("这个工作台版本读不到标记，备注存不了");
  return body as MarkersState;
}

function useProjectMarkers(projectId: string, editRevision: string) {
  const url = `/api/v1/projects/${encodeURIComponent(projectId)}/markers`;
  const [state, setState] = useState<MarkersState | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const sequence = useRef(0);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    const current = ++sequence.current;
    const next = await request(url);
    if (mounted.current && current === sequence.current) setState(next);
    return next;
  }, [url]);

  useEffect(() => {
    setError("");
    void load().catch((cause) => { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); });
  }, [load, editRevision]);

  useEffect(() => subscribeProjectFileChanges((payload) => {
    if (isMarkersChange(payload, projectId) && !busy.current) void load().catch(() => undefined);
  }), [load, projectId]);

  /**
   * Re-reads before every write and applies the change to what is on disk now,
   * so a flag the timeline saved a moment ago is kept. The write itself is still
   * compare-and-swap; a conflict reloads and asks for one more save.
   */
  const save = useCallback(async (key: string, change: (markers: TimelineMarker[]) => TimelineMarker[]) => {
    if (busy.current) return false;
    busy.current = true;
    setSaving(key);
    try {
      const current = await load();
      const markers = change(current.document.markers);
      const next = await request(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmed: true,
          expectedRevision: current.revision,
          expectedEditRevision: current.editRevision,
          document: { schemaVersion: 1, editRevision: current.editRevision, markers },
        }),
      });
      sequence.current += 1;
      if (mounted.current) {
        setState(next);
        setError("");
      }
      return true;
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
      await load().catch(() => undefined);
      return false;
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(null);
    }
  }, [load, url]);

  return { state, error, saving, save };
}

type ThumbState = { status: "idle" | "loading" | "none" | "failed" } | { status: "ready"; url: string };

const FrameThumb = memo(function FrameThumb({
  projectId,
  source,
  sourceTime,
  root,
}: {
  projectId: string;
  source: string | null;
  sourceTime: number;
  root: Element | null;
}) {
  const node = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [thumb, setThumb] = useState<ThumbState>({ status: "idle" });
  const url = source === null ? null : buildTimelineFrameUrl({ projectId, source, time: sourceTime, width: THUMB_WIDTH });

  useEffect(() => {
    const element = node.current;
    if (!element || url === null) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setVisible(true);
      observer.disconnect();
    }, { root, rootMargin: "320px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [root, url]);

  useEffect(() => {
    if (url === null) {
      setThumb({ status: "none" });
      return;
    }
    if (!visible) {
      setThumb({ status: "idle" });
      return;
    }
    let stale = false;
    let objectUrl: string | null = null;
    setThumb({ status: "loading" });
    requestTimelineFrameBlob(url).then((blob) => {
      if (stale) return;
      objectUrl = URL.createObjectURL(blob);
      setThumb({ status: "ready", url: objectUrl });
    }, () => {
      if (!stale) setThumb({ status: "failed" });
    });
    return () => {
      stale = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, visible]);

  return (
    <span ref={node} className="cf-frame-thumb__picture" data-thumb-status={thumb.status}>
      {thumb.status === "ready"
        ? <img src={thumb.url} alt="" draggable={false} />
        : <span>{thumb.status === "none" ? "无画面" : thumb.status === "failed" ? "取帧失败" : ""}</span>}
    </span>
  );
});

export interface FrameNotesPanelProps {
  projectId: string;
  document: EditListDocument | null;
  editRevision: string;
  /** Index of the tile under the playhead; passed instead of the time so playback re-renders once a tile, not every frame. */
  currentIndex: number;
  onSeek: (time: number) => void;
  /** Bring the playing tile into view each time the panel is opened. */
  active: boolean;
}

export const FrameNotesPanel = memo(function FrameNotesPanel({
  projectId,
  document,
  editRevision,
  currentIndex: playingIndex,
  onSeek,
  active,
}: FrameNotesPanelProps) {
  const markers = useProjectMarkers(projectId, editRevision);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [list, setList] = useState<HTMLOListElement | null>(null);
  const duration = document?.duration ?? 0;
  const step = frameStep(duration);
  const times = useMemo(() => frameTimes(duration), [duration]);
  const all = useMemo(() => markers.state?.document.markers ?? [], [markers.state]);
  const currentIndex = Math.min(times.length - 1, playingIndex);

  const tiles = useMemo(() => times.map((start) => {
    const end = start + step;
    const inWindow = all.filter((marker) => marker.start >= start - 1e-6 && marker.start < end - 1e-6);
    const own = inWindow.find((marker) => marker.id.startsWith(FRAME_NOTE_PREFIX)) ?? null;
    return {
      start,
      key: own?.id ?? `${FRAME_NOTE_PREFIX}${Math.round(start * 1000)}`,
      own,
      others: inWindow.filter((marker) => marker !== own),
      position: frameSourceAt(document, start),
    };
  }), [all, document, step, times]);

  const dirty = Object.entries(drafts).some(([key, text]) => {
    const tile = tiles.find((candidate) => candidate.key === key);
    return (tile?.own ? markerText(tile.own) : "") !== text.trim();
  });
  useRuntimeProtection(dirty || markers.saving !== null, false, `frame-notes:${projectId}`);

  useEffect(() => {
    if (!active || !list) return;
    const tile = list.querySelector<HTMLElement>('[data-current="true"]');
    tile?.scrollIntoView?.({ block: "nearest" });
    // Only on opening: following the playhead would pull the list out from under a person typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, list]);

  const commit = useCallback(async (tile: (typeof tiles)[number]) => {
    const text = drafts[tile.key];
    if (text === undefined) return;
    const saved = tile.own ? markerText(tile.own) : "";
    if (text.trim() === saved) {
      setDrafts(({ [tile.key]: _, ...rest }) => rest);
      return;
    }
    const ok = await markers.save(tile.key, (current) => {
      const others = current.filter((marker) => marker.id !== tile.own?.id);
      let id = tile.own?.id ?? tile.key;
      if (!tile.own && others.some((marker) => marker.id === id)) id = `${id}-${crypto.randomUUID().slice(0, 6)}`;
      const next = noteToMarker(id, tile.own?.start ?? tile.start, text);
      return next ? [...others, next] : others;
    });
    if (ok) setDrafts(({ [tile.key]: _, ...rest }) => rest);
  }, [drafts, markers]);

  const state = markers.state;
  return (
    <div className="cf-frames" data-frame-step={step} data-frame-count={times.length} data-frame-notes={all.filter((marker) => marker.id.startsWith(FRAME_NOTE_PREFIX)).length}>
      {state?.stale && <p className="cf-frames__notice" role="status">口播改过，备注位置可能偏移；保存任一条即按现在的口播重新绑定</p>}
      {markers.error && <p className="cf-frames__notice is-error" role="alert">{markers.error}</p>}
      {!document ? <p className="cf-frames__empty">正在载入…</p> : (
        <ol ref={setList} className="cf-frames__list" aria-label={`画面列表，每 ${step} 秒一格`}>
          {tiles.map((tile, index) => {
            const draft = drafts[tile.key];
            const value = draft ?? (tile.own ? markerText(tile.own) : "");
            const isDirty = draft !== undefined && draft.trim() !== (tile.own ? markerText(tile.own) : "");
            return (
              <li
                key={tile.start}
                className="cf-frame"
                data-current={index === currentIndex ? "true" : undefined}
                data-has-note={tile.own ? "true" : undefined}
                data-frame-time={tile.start}
              >
                <button type="button" className="cf-frame-thumb" aria-label={`跳到 ${formatFrameTime(tile.start)}`} onClick={() => onSeek(tile.start)}>
                  <FrameThumb projectId={projectId} source={tile.position?.source ?? null} sourceTime={tile.position?.time ?? 0} root={list} />
                  <span className="cf-frame-thumb__time">{formatFrameTime(tile.start)}</span>
                </button>
                <div className="cf-frame-body">
                  <textarea
                    aria-label={`${formatFrameTime(tile.start)} 的问题`}
                    placeholder="这一刻有什么问题"
                    maxLength={FRAME_NOTE_MAX}
                    rows={2}
                    value={value}
                    disabled={!state}
                    onChange={(event) => {
                      const text = event.target.value;
                      setDrafts((current) => ({ ...current, [tile.key]: text }));
                    }}
                    onBlur={() => { void commit(tile); }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void commit(tile);
                      }
                      if (event.key === "Escape") {
                        setDrafts(({ [tile.key]: _, ...rest }) => rest);
                      }
                    }}
                  />
                  {markers.saving === tile.key
                    ? <small className="cf-frame-status">保存中…</small>
                    : isDirty ? <small className="cf-frame-status is-dirty">未保存</small> : null}
                  {tile.others.map((marker) => (
                    <small key={marker.id} className="cf-frame-marker" title={marker.note ?? marker.label}>标记 · {marker.label}</small>
                  ))}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
});
