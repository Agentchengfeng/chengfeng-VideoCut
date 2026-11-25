// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { TimelineSelectionStore } from './timelineSelection';

describe('single timeline selection and deletion', () => {
  it('routes deletion only to the most recently selected track owner', async () => {
    const store = new TimelineSelectionStore();
    const main = vi.fn(async () => true), audio = vi.fn(async () => true), marker = vi.fn(async () => true);
    for (const [kind, remove] of [['main', main], ['audio', audio], ['marker', marker]] as const) store.updateOwner(kind, { canDelete: () => true, remove });
    store.select({kind:'main',id:'same-id'}); store.select({kind:'audio',id:'same-id'});
    await store.deleteSelected();
    expect(audio).toHaveBeenCalledExactlyOnceWith('same-id'); expect(main).not.toHaveBeenCalled(); expect(marker).not.toHaveBeenCalled();
    store.select({kind:'marker',id:'same-id'}); await store.deleteSelected();
    expect(marker).toHaveBeenCalledExactlyOnceWith('same-id'); expect(store.getSnapshot().target).toBeNull();
  });
  it.each(['visual','insert'] as const)('never falls back to a previous main selection for unsupported %s', async kind => {
    const store = new TimelineSelectionStore(), remove = vi.fn(async()=>true);
    store.updateOwner('main',{canDelete:()=>true,remove});
    store.select({kind:'main',id:'main'});store.select({kind,id:'other'});
    expect(store.getSnapshot().canDelete).toBe(false); await store.deleteSelected(); expect(remove).not.toHaveBeenCalled();
  });
  it('blocks repeated deletion synchronously and does not clear a newer selection when the first write finishes', async () => {
    const store = new TimelineSelectionStore(); let finish!: (ok:boolean)=>void;
    const remove = vi.fn(()=>new Promise<boolean>(resolve=>{finish=resolve;}));
    store.updateOwner('audio',{canDelete:()=>true,remove});store.select({kind:'audio',id:'first'});
    const pending=store.deleteSelected(); void store.deleteSelected();
    store.select({kind:'audio',id:'second'}); void store.deleteSelected();
    expect(remove).toHaveBeenCalledTimes(1); expect(store.getSnapshot().deleting).toBe(true);
    finish(true);await pending;
    expect(store.getSnapshot().target).toEqual({kind:'audio',id:'second'});expect(store.getSnapshot().deleting).toBe(false);
  });
  it('keeps selection on failed writes, reports rejected promises, and permits a deliberate retry', async () => {
    const store = new TimelineSelectionStore(), remove=vi.fn().mockRejectedValueOnce(new Error('版本冲突')).mockResolvedValueOnce(true);
    store.updateOwner('marker',{canDelete:()=>true,remove});store.select({kind:'marker',id:'note'});
    await expect(store.deleteSelected()).resolves.toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({target:{kind:'marker',id:'note'},deleting:false,error:'版本冲突'});
    await store.deleteSelected();expect(store.getSnapshot()).toMatchObject({target:null,error:null});
  });
  it('blocks dirty or stale owners without deleting or discarding their target', async () => {
    const store = new TimelineSelectionStore(),remove=vi.fn(async()=>true);
    store.updateOwner('audio',{canDelete:()=>false,remove,reason:'请先保存或取消音效调整'});store.select({kind:'audio',id:'draft'});
    await store.deleteSelected();expect(remove).not.toHaveBeenCalled();expect(store.getSnapshot().reason).toBe('请先保存或取消音效调整');
    expect(store.getSnapshot().target?.id).toBe('draft');
  });
});
