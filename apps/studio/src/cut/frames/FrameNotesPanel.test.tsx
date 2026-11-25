// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditListDocument, TimelineMarker } from '@video-workbench/core';
import { FrameNotesPanel, frameSourceAt, frameStep, frameTimes, noteToMarker } from './FrameNotesPanel';
import { runtimeProtection } from '../../runtime/activity';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const mocks = vi.hoisted(() => ({ listeners: new Set<(payload: unknown) => void>() }));
vi.mock('../../product/projectEvents', () => ({
  subscribeProjectFileChanges: (listener: (payload: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
}));

const segment = (id: string, source: string, sourceStart: number, sourceEnd: number, timelineStart: number) => (
  { id, source, sourceStart, sourceEnd, timelineStart, trackId: 'a-roll' as const, playbackRate: 1 }
);
const doc = (segments: ReturnType<typeof segment>[], duration: number) => ({ duration, segments } as unknown as EditListDocument);

describe('frame list rules', () => {
  it('puts a tile every two seconds, widening the step for long cuts', () => {
    expect(frameStep(188.46)).toBe(2);
    expect(frameTimes(7)).toEqual([0, 2, 4, 6]);
    expect(frameTimes(188.46)).toHaveLength(95);
    expect(frameStep(600)).toBe(4);
    expect(frameTimes(600).length).toBeLessThanOrEqual(150);
    expect(frameTimes(0)).toEqual([]);
  });

  it('maps a cut time back into its source, and has no picture for an audio source', () => {
    const cut = doc([segment('a', 'input/source.mp4', 10, 20, 0), segment('b', 'input/source.mp4', 30, 40, 10)], 20);
    expect(frameSourceAt(cut, 12)).toEqual({ source: 'input/source.mp4', time: 32 });
    expect(frameSourceAt(cut, 0)).toEqual({ source: 'input/source.mp4', time: 10 });
    expect(frameSourceAt(doc([segment('a', 'input/voice.wav', 0, 10, 0)], 10), 4)).toBeNull();
    expect(frameSourceAt(null, 1)).toBeNull();
  });

  it('names the marker after the first line and keeps the whole note', () => {
    expect(noteToMarker('frame-2000', 2, '  四个角有黑边  ')).toEqual({ id: 'frame-2000', start: 2, duration: 0, label: '四个角有黑边' });
    expect(noteToMarker('frame-2000', 2, '黑边\n图片库那张卡')).toEqual({ id: 'frame-2000', start: 2, duration: 0, label: '黑边', note: '黑边\n图片库那张卡' });
    expect(noteToMarker('frame-2000', 2, '   ')).toBeNull();
    expect(noteToMarker('frame-0', 0, 'x'.repeat(900))!.label).toHaveLength(80);
    expect(noteToMarker('frame-0', 0, 'x'.repeat(900))!.note).toHaveLength(500);
  });
});

let root: Root | null;
let protectionSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { protectionSpy = vi.spyOn(runtimeProtection, 'set'); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  const keys = new Set(protectionSpy.mock.calls.map(call => call[0] as symbol));
  vi.restoreAllMocks();
  for (const key of keys) runtimeProtection.set(key, false);
  vi.unstubAllGlobals(); document.body.replaceChildren(); mocks.listeners.clear();
});

async function setup({ markers = [] as TimelineMarker[], source = 'input/source.mp4', index = 0 } = {}) {
  let persisted = { revision: 'r1', editRevision: 'e1', duration: 7, stale: false, document: { schemaVersion: 1, editRevision: 'e1', markers } };
  const writes: Array<{ expectedRevision: string; document: typeof persisted.document }> = [];
  const frames: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/media/frame')) { frames.push(url); return new Response(new Blob(['jpg'], { type: 'image/jpeg' })); }
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)); writes.push(body);
      persisted = { ...persisted, revision: `r${writes.length + 1}`, document: body.document };
    }
    return new Response(JSON.stringify(persisted));
  }));
  if (!URL.createObjectURL) Object.assign(URL, { createObjectURL: () => '', revokeObjectURL: () => {} });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:frame');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  // No layout in the test DOM: every tile counts as scrolled into view.
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const seek = vi.fn();
  const cut = doc([segment('a', source, 0, 7, 0)], 7);
  await act(async () => root!.render(<FrameNotesPanel projectId="p" document={cut} editRevision="e1" currentIndex={index} onSeek={seek} active />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const field = (time: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${time} 的问题"]`)!;
  const type = (time: string, value: string) => act(() => {
    const element = field(time);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const blur = async (time: string) => { await act(async () => { field(time).dispatchEvent(new FocusEvent('focusout', { bubbles: true })); }); };
  return { host, seek, field, type, blur, writes, frames, replace: (next: TimelineMarker[]) => { persisted = { ...persisted, revision: 'r9', document: { ...persisted.document, markers: next } }; } };
}

it('lists the cut in time order with a picture per tile, and a tile click seeks there', async () => {
  const t = await setup({ index: 1 });
  const tiles = [...t.host.querySelectorAll('li.cf-frame')];
  expect(tiles.map(tile => tile.querySelector('.cf-frame-thumb__time')!.textContent)).toEqual(['0:00', '0:02', '0:04', '0:06']);
  expect(tiles[1]!.getAttribute('data-current')).toBe('true');
  expect(t.frames.length).toBe(4);
  expect(t.frames[2]).toContain('time=4.000');
  await act(async () => t.host.querySelector<HTMLButtonElement>('[aria-label="跳到 0:04"]')!.click());
  expect(t.seek).toHaveBeenCalledWith(4);
});

it('saves a typed note as a frame marker at that tile, keeping markers the timeline wrote', async () => {
  const t = await setup({ markers: [{ id: 'mark-1', start: 1, duration: 0, label: '时间线上的旗' }] });
  expect(t.host.querySelector('li[data-frame-time="0"] .cf-frame-marker')!.textContent).toBe('标记 · 时间线上的旗');
  t.type('0:04', '四个角有黑边\n图片库那张');
  expect(t.host.querySelector('li[data-frame-time="4"] .cf-frame-status')!.textContent).toBe('未保存');
  await t.blur('0:04');
  expect(t.writes).toHaveLength(1);
  expect(t.writes[0]!.document.markers).toEqual([
    { id: 'mark-1', start: 1, duration: 0, label: '时间线上的旗' },
    { id: 'frame-4000', start: 4, duration: 0, label: '四个角有黑边', note: '四个角有黑边\n图片库那张' },
  ]);
  expect(t.host.querySelector('li[data-frame-time="4"]')!.getAttribute('data-has-note')).toBe('true');
  expect(t.field('0:04').value).toBe('四个角有黑边\n图片库那张');
  expect(t.host.querySelector('li[data-frame-time="4"] .cf-frame-status')).toBeNull();
});

it('re-reads before writing so a flag saved elsewhere meanwhile is not lost', async () => {
  const t = await setup();
  t.replace([{ id: 'mark-9', start: 6, duration: 0, label: '刚打的旗' }]);
  t.type('0:02', '字太小');
  await t.blur('0:02');
  expect(t.writes[0]!.expectedRevision).toBe('r9');
  expect(t.writes[0]!.document.markers.map(m => m.id)).toEqual(['mark-9', 'frame-2000']);
});

it('clearing a note removes its marker; an unchanged note writes nothing', async () => {
  const t = await setup({ markers: [{ id: 'frame-2000', start: 2.5, duration: 0, label: '字太小' }] });
  expect(t.field('0:02').value).toBe('字太小');
  await t.blur('0:02');
  expect(t.writes).toHaveLength(0);
  t.type('0:02', '   ');
  await t.blur('0:02');
  expect(t.writes).toHaveLength(1);
  expect(t.writes[0]!.document.markers).toEqual([]);
});

it('an audio-only cut still takes notes but shows no picture', async () => {
  const t = await setup({ source: 'input/voice.wav' });
  expect(t.frames).toHaveLength(0);
  expect(t.host.querySelector('[data-thumb-status="none"]')!.textContent).toBe('无画面');
  t.type('0:00', '开头太慢');
  await t.blur('0:00');
  expect(t.writes[0]!.document.markers).toEqual([{ id: 'frame-0', start: 0, duration: 0, label: '开头太慢' }]);
});
