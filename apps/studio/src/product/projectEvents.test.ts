import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProjectFileChangeHub,
  type ProjectEventChannel,
  type ProjectEventLocks,
  type ProjectFileChangeCrossTab,
  type ProjectFileChangeListener,
} from "./projectEvents";

class FakeEventSource {
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(type: "file-change", listener: (event: Event) => void) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: "file-change", listener: (event: Event) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closed = true;
  }

  emit(event: Event) {
    for (const listener of this.listeners.get("file-change") ?? []) listener(event);
  }
}

/** One exclusive lock per name, granted in request order, like navigator.locks. */
class FakeLocks implements ProjectEventLocks {
  private held = false;
  private readonly queue: Array<{ grant: () => void; cancel: () => void }> = [];

  request(_name: string, options: { signal?: AbortSignal }, callback: (lock: unknown) => Promise<void>) {
    return new Promise<unknown>((resolve, reject) => {
      const entry = {
        grant: () => {
          this.held = true;
          void Promise.resolve(callback({})).then((value) => {
            this.held = false;
            resolve(value);
            this.next();
          });
        },
        cancel: () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      };
      options.signal?.addEventListener("abort", () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
          entry.cancel();
        }
      });
      this.queue.push(entry);
      queueMicrotask(() => this.next());
    });
  }

  private next() {
    if (this.held) return;
    this.queue.shift()?.grant();
  }
}

/** BroadcastChannel delivers to every other open channel of the same name. */
class FakeChannelBus {
  readonly channels = new Set<FakeChannel>();
  create = (name: string): ProjectEventChannel => new FakeChannel(this, name);
}

class FakeChannel implements ProjectEventChannel {
  readonly listeners = new Set<(event: MessageEvent) => void>();
  closed = false;

  constructor(readonly bus: FakeChannelBus, readonly name: string) {
    bus.channels.add(this);
  }

  postMessage(message: unknown) {
    for (const other of this.bus.channels) {
      if (other === this || other.closed || other.name !== this.name) continue;
      for (const listener of other.listeners) listener(new MessageEvent("message", { data: message }));
    }
  }

  addEventListener(_type: "message", listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (event: MessageEvent) => void) {
    this.listeners.delete(listener);
  }

  close() {
    this.closed = true;
    this.bus.channels.delete(this);
  }
}

/** Two or more "pages": separate hubs that share only the browser's locks and channels. */
function pages(count: number) {
  const locks = new FakeLocks();
  const bus = new FakeChannelBus();
  const crossTab: ProjectFileChangeCrossTab = { locks, createChannel: bus.create };
  const sources: Array<FakeEventSource & { page: number }> = [];
  const hubs = Array.from({ length: count }, (_unused, page) => createProjectFileChangeHub({
    crossTab,
    createEventSource: (url) => {
      const source = Object.assign(new FakeEventSource(url), { page });
      sources.push(source);
      return source;
    },
  }));
  return { hubs, sources, bus };
}

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe("Product project file-change events", () => {
  it("shares one /api/events EventSource and closes it after the final subscriber", () => {
    vi.useFakeTimers();
    const sources: FakeEventSource[] = [];
    const hub = createProjectFileChangeHub({
      createEventSource: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
    });
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = hub.subscribe(first);
    const unsubscribeSecond = hub.subscribe(second);

    expect(sources).toHaveLength(1);
    expect(sources[0].url).toBe("/api/events");
    const event = new MessageEvent("file-change", { data: '{"path":"transcript.json"}' });
    sources[0].emit(event);
    expect(first).toHaveBeenCalledWith(event);
    expect(second).toHaveBeenCalledWith(event);

    unsubscribeFirst();
    vi.runAllTimers();
    expect(sources[0].closed).toBe(false);
    unsubscribeSecond();
    vi.runAllTimers();
    expect(sources[0].closed).toBe(true);
  });

  it("reuses the SSE connection across a StrictMode cleanup-remount probe", () => {
    vi.useFakeTimers();
    const sources: FakeEventSource[] = [];
    const hub = createProjectFileChangeHub({
      createEventSource: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
    });

    hub.subscribe(vi.fn())();
    const unsubscribe = hub.subscribe(vi.fn());
    vi.runAllTimers();

    expect(sources).toHaveLength(1);
    expect(sources[0].closed).toBe(false);
    unsubscribe();
  });

  it("uses one Vite HMR listener and forwards hf:file-change payloads", () => {
    vi.useFakeTimers();
    let handler: ProjectFileChangeListener | null = null;
    const hot = {
      on: vi.fn((_event: "hf:file-change", listener: ProjectFileChangeListener) => {
        handler = listener;
      }),
      off: vi.fn(),
    };
    const createEventSource = vi.fn();
    const hub = createProjectFileChangeHub({ hot, createEventSource });
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = hub.subscribe(first);
    const unsubscribeSecond = hub.subscribe(second);
    const payload = { path: "edit-list.json", projectId: "project-a" };
    handler?.(payload);

    expect(hot.on).toHaveBeenCalledTimes(1);
    expect(createEventSource).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledWith(payload);
    expect(second).toHaveBeenCalledWith(payload);

    unsubscribeFirst();
    unsubscribeSecond();
    vi.runAllTimers();
    expect(hot.off).toHaveBeenCalledWith("hf:file-change", expect.any(Function));
  });

  it("lets six open pages share one /api/events stream and relays every event", async () => {
    vi.useFakeTimers();
    const { hubs, sources } = pages(6);
    const heard = hubs.map(() => vi.fn());
    hubs.forEach((hub, index) => hub.subscribe(heard[index]));
    await settle();

    expect(sources).toHaveLength(1);
    expect(sources[0].url).toBe("/api/events");
    const event = new MessageEvent("file-change", { data: '{"projectId":"a","path":"markers.json"}' });
    sources[0].emit(event);

    expect(heard[sources[0].page]).toHaveBeenCalledWith(event);
    for (const [index, listener] of heard.entries()) {
      expect(listener).toHaveBeenCalledTimes(1);
      expect((listener.mock.calls[0][0] as MessageEvent).data).toBe('{"projectId":"a","path":"markers.json"}');
      if (index !== sources[0].page) expect(listener.mock.calls[0][0]).not.toBe(event);
    }
  });

  it("hands the stream to a waiting page when the page holding it closes", async () => {
    vi.useFakeTimers();
    const { hubs, sources } = pages(2);
    const first = vi.fn();
    const second = vi.fn();
    const closeFirst = hubs[0].subscribe(first);
    hubs[1].subscribe(second);
    await settle();
    expect(sources.map((source) => source.page)).toEqual([0]);

    closeFirst();
    vi.runAllTimers();
    await settle();

    expect(sources[0].closed).toBe(true);
    expect(sources).toHaveLength(2);
    expect(sources[1].page).toBe(1);
    expect(sources[1].closed).toBe(false);
    const event = new MessageEvent("file-change", { data: '{"path":"edit-list.json"}' });
    sources[1].emit(event);
    expect(second).toHaveBeenCalledWith(event);
    expect(first).not.toHaveBeenCalled();
  });

  it("drops a waiting page out of the queue when it closes first", async () => {
    vi.useFakeTimers();
    const { hubs, sources, bus } = pages(2);
    const closeFirst = hubs[0].subscribe(vi.fn());
    const closeSecond = hubs[1].subscribe(vi.fn());
    await settle();

    closeSecond();
    vi.runAllTimers();
    await settle();
    expect(bus.channels.size).toBe(1);

    closeFirst();
    vi.runAllTimers();
    await settle();
    expect(sources).toHaveLength(1);
    expect(sources[0].closed).toBe(true);
    expect(bus.channels.size).toBe(0);
  });

  it("keeps sharing across a StrictMode cleanup-remount probe", async () => {
    vi.useFakeTimers();
    const { hubs, sources } = pages(2);
    hubs[0].subscribe(vi.fn())();
    const listener = vi.fn();
    hubs[0].subscribe(listener);
    hubs[1].subscribe(vi.fn());
    vi.runAllTimers();
    await settle();

    expect(sources).toHaveLength(1);
    expect(sources[0].closed).toBe(false);
  });

  it("falls back to its own stream when the browser refuses the lock", async () => {
    vi.useFakeTimers();
    const createEventSource = vi.fn((url: string) => new FakeEventSource(url));
    const hub = createProjectFileChangeHub({
      createEventSource,
      crossTab: {
        locks: { request: () => Promise.reject(Object.assign(new Error("denied"), { name: "SecurityError" })) },
        createChannel: new FakeChannelBus().create,
      },
    });
    const listener = vi.fn();
    hub.subscribe(listener);
    await settle();

    expect(createEventSource).toHaveBeenCalledTimes(1);
    const event = new MessageEvent("file-change", { data: "{}" });
    (createEventSource.mock.results[0].value as FakeEventSource).emit(event);
    expect(listener).toHaveBeenCalledWith(event);
  });

  it("ignores channel messages that are not relayed file changes", async () => {
    vi.useFakeTimers();
    const { hubs, bus } = pages(2);
    const listener = vi.fn();
    hubs[0].subscribe(vi.fn());
    hubs[1].subscribe(listener);
    await settle();

    const stranger = bus.create("chengfeng-videocut:project-events:v1");
    stranger.postMessage({ type: "something-else" });
    stranger.postMessage("file-change");
    expect(listener).not.toHaveBeenCalled();
  });
});
