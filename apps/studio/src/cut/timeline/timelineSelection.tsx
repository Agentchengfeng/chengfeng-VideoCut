import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";

export type TimelineTarget = { kind: "main" | "audio" | "marker" | "visual" | "insert"; id: string };
type Owner = { canDelete: (id: string) => boolean; remove: (id: string) => Promise<boolean | void>; reason?: string };
const labels = { main: "口播片段", audio: "音效", marker: "标记", visual: "画面", insert: "插入片段" };
const empty = { target: null as TimelineTarget | null, canDelete: false, deleting: false, label: "片段", reason: "先选择要删除的对象", error: null as string | null };

/** Selection is UI state only. Each owner retains its own CAS/write contract. */
export class TimelineSelectionStore {
  private target: TimelineTarget | null = null;
  private generation = 0;
  private deleting = false;
  private error: string | null = null;
  private owners = new Map<TimelineTarget["kind"], Owner>();
  private listeners = new Set<() => void>();
  private snapshot = empty;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  getSelectionVersion = () => this.generation;
  private publish() {
    const owner = this.target && this.owners.get(this.target.kind);
    const next = { target: this.target, deleting: this.deleting, canDelete: Boolean(this.target && owner && !this.deleting && owner.canDelete(this.target.id)), label: this.target ? labels[this.target.kind] : "片段", reason: this.deleting ? "正在保存" : this.target ? owner?.reason ?? "当前对象不支持此删除操作" : "先选择要删除的对象", error: this.error };
    if (Object.keys(next).every(key => next[key as keyof typeof next] === this.snapshot[key as keyof typeof next])) return;
    this.snapshot = next; this.listeners.forEach(listener => listener());
  }
  select = (target: TimelineTarget | null) => {
    if (target?.kind === this.target?.kind && target?.id === this.target?.id) return;
    this.target = target; this.error = null; this.generation++; this.publish();
  };
  clear = (kind: TimelineTarget["kind"], id?: string) => { if (this.target?.kind === kind && (id === undefined || this.target.id === id)) this.select(null); };
  updateOwner(kind: TimelineTarget["kind"], owner: Owner) { this.owners.set(kind, owner); this.publish(); }
  removeOwner(kind: TimelineTarget["kind"]) { this.owners.delete(kind); this.clear(kind); this.publish(); }
  deleteSelected = async () => {
    const target = this.target, generation = this.generation;
    const owner = target && this.owners.get(target.kind);
    if (!target || !owner || this.deleting || !owner.canDelete(target.id)) return;
    this.deleting = true; this.error = null; this.publish();
    try { const success = await owner.remove(target.id); if (success !== false && generation === this.generation) this.select(null); }
    catch (cause) { if (generation === this.generation) this.error = cause instanceof Error ? cause.message : "删除失败，请重试"; }
    finally { this.deleting = false; this.publish(); }
  };
}
const Context = createContext<TimelineSelectionStore | null>(null);
export function TimelineSelectionProvider({ children }: { children: ReactNode }) {
  const store = useRef<TimelineSelectionStore | null>(null);
  store.current ??= new TimelineSelectionStore();
  return <Context.Provider value={store.current}>{children}</Context.Provider>;
}
export function useTimelineSelection() {
  const context = useContext(Context);
  const fallback = useRef<TimelineSelectionStore | null>(null);
  fallback.current ??= new TimelineSelectionStore();
  const store = context ?? fallback.current;
  return { store, ...useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot) };
}
export function useTimelineSelectionOwner(store: TimelineSelectionStore, kind: TimelineTarget["kind"], owner: Owner) {
  // Updating callbacks alone must not schedule another render. publish compares
  // the actual target/capability snapshot, avoiding effect-registration loops.
  useLayoutEffect(() => { store.updateOwner(kind, owner); });
  useLayoutEffect(() => () => store.removeOwner(kind), [store, kind]);
}
