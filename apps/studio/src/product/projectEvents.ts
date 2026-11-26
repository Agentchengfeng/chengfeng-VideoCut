export type ProjectFileChangeListener = (payload?: unknown) => void;

interface ProjectFileChangeHotChannel {
  on(event: "hf:file-change", listener: ProjectFileChangeListener): void;
  off?(event: "hf:file-change", listener: ProjectFileChangeListener): void;
}

interface ProjectEventSource {
  addEventListener(type: "file-change", listener: (event: Event) => void): void;
  removeEventListener(type: "file-change", listener: (event: Event) => void): void;
  close(): void;
}

/** The part of the Web Locks API the hub uses. */
export interface ProjectEventLocks {
  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<unknown>;
}

/** The part of BroadcastChannel the hub uses. */
export interface ProjectEventChannel {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  close(): void;
}

/**
 * How Studio pages of one origin agree on a single event stream.
 *
 * Every Studio page used to hold its own `/api/events` stream for as long as it
 * was open. A browser keeps at most six HTTP/1.1 connections per origin, so the
 * sixth open review page took the last one and every later request — the next
 * page's HTML, its preview, its thumbnails — queued behind six streams that never
 * end. The page showed "正在准备剪辑预览…" for minutes while the service itself
 * answered curl in milliseconds.
 *
 * Now one page holds the stream (whoever holds the lock) and rebroadcasts each
 * event to the others. When that page goes, the lock passes to a waiting page,
 * which opens the stream in its place.
 */
export interface ProjectFileChangeCrossTab {
  locks: ProjectEventLocks;
  createChannel: (name: string) => ProjectEventChannel;
}

interface ProjectFileChangeHubOptions {
  hot?: ProjectFileChangeHotChannel | null;
  createEventSource?: (url: string) => ProjectEventSource;
  /** Share one stream across pages; null keeps one stream per hub. */
  crossTab?: ProjectFileChangeCrossTab | null;
}

export interface ProjectFileChangeHub {
  subscribe(listener: ProjectFileChangeListener): () => void;
}

export const PROJECT_EVENTS_SHARED_NAME = "chengfeng-videocut:project-events:v1";

interface RelayedFileChange {
  type: "file-change";
  data: unknown;
}

function isRelayedFileChange(value: unknown): value is RelayedFileChange {
  return Boolean(value) && typeof value === "object" && (value as { type?: unknown }).type === "file-change";
}

/** Consumers read `event.data`, exactly as they do from the stream itself. */
function relayedEvent(data: unknown): unknown {
  return typeof MessageEvent === "function" ? new MessageEvent("file-change", { data }) : { data };
}

function isAbort(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

/** Web Locks and BroadcastChannel when this page can use them; otherwise null. */
export function detectBrowserCrossTab(): ProjectFileChangeCrossTab | null {
  if (typeof window === "undefined" || typeof BroadcastChannel !== "function") return null;
  if (globalThis.isSecureContext === false) return null;
  const locks = (globalThis.navigator as { locks?: unknown } | undefined)?.locks as ProjectEventLocks | undefined;
  if (!locks || typeof locks.request !== "function") return null;
  return {
    locks: { request: (name, options, callback) => locks.request(name, options, callback) },
    createChannel: (name) => new BroadcastChannel(name),
  };
}

/**
 * Own the project file-change transport for Product Studio consumers.
 *
 * Vite development uses its native HMR event. Packaged/served Studio uses a
 * single shared SSE connection, avoiding one long-lived HTTP stream per hook —
 * and, where the browser allows, one per origin rather than one per page.
 */
export function createProjectFileChangeHub(
  options: ProjectFileChangeHubOptions = {},
): ProjectFileChangeHub {
  const hot = options.hot ?? null;
  const crossTab = options.crossTab ?? null;
  const createEventSource = options.createEventSource
    ?? ((url: string) => new EventSource(url));
  const listeners = new Set<ProjectFileChangeListener>();
  let source: ProjectEventSource | null = null;
  let hotConnected = false;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  interface SharedState {
    channel: ProjectEventChannel;
    onMessage: (event: MessageEvent) => void;
    controller: AbortController | null;
    stream: ProjectEventSource | null;
    relay: ((event: Event) => void) | null;
    release: (() => void) | null;
    stopped: boolean;
  }
  let shared: SharedState | null = null;

  const dispatch = (payload?: unknown) => {
    for (const listener of [...listeners]) listener(payload);
  };
  const dispatchServerEvent = (event: Event) => dispatch(event);

  const openOwnSource = () => {
    if (source) return;
    source = createEventSource("/api/events");
    source.addEventListener("file-change", dispatchServerEvent);
  };

  const connectShared = (sharing: ProjectFileChangeCrossTab) => {
    if (shared) return;
    const channel = sharing.createChannel(PROJECT_EVENTS_SHARED_NAME);
    const state: SharedState = {
      channel,
      onMessage: (event) => {
        if (state.stream) return;
        if (isRelayedFileChange(event.data)) dispatch(relayedEvent(event.data.data));
      },
      controller: typeof AbortController === "function" ? new AbortController() : null,
      stream: null,
      relay: null,
      release: null,
      stopped: false,
    };
    channel.addEventListener("message", state.onMessage);
    shared = state;
    const lockOptions = state.controller ? { signal: state.controller.signal } : {};
    sharing.locks.request(PROJECT_EVENTS_SHARED_NAME, lockOptions, () => {
      if (state.stopped) return Promise.resolve();
      return new Promise<void>((release) => {
        state.release = release;
        const stream = createEventSource("/api/events");
        state.relay = (event: Event) => {
          dispatch(event);
          const message: RelayedFileChange = { type: "file-change", data: (event as MessageEvent).data };
          try {
            channel.postMessage(message);
          } catch {
            // A closed channel must not stop this page from hearing its own events.
          }
        };
        stream.addEventListener("file-change", state.relay);
        state.stream = stream;
      });
    }).catch((error: unknown) => {
      if (state.stopped || isAbort(error)) return;
      // Locks refused outright: hear events the old way rather than not at all.
      if (shared === state) openOwnSource();
    });
  };

  const connect = () => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (hot) {
      if (!hotConnected) {
        hot.on("hf:file-change", dispatch);
        hotConnected = true;
      }
      return;
    }
    if (crossTab) {
      connectShared(crossTab);
      return;
    }
    openOwnSource();
  };

  const disconnect = () => {
    if (hotConnected) {
      hot?.off?.("hf:file-change", dispatch);
      hotConnected = false;
    }
    if (shared) {
      const state = shared;
      shared = null;
      state.stopped = true;
      state.controller?.abort();
      if (state.stream && state.relay) {
        state.stream.removeEventListener("file-change", state.relay);
        state.stream.close();
      }
      state.stream = null;
      // Hand the lock to the next waiting page, which opens the stream.
      state.release?.();
      state.channel.removeEventListener("message", state.onMessage);
      state.channel.close();
    }
    if (source) {
      source.removeEventListener("file-change", dispatchServerEvent);
      source.close();
      source = null;
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      connect();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
        if (listeners.size > 0 || closeTimer !== null) return;
        // Coalesce React StrictMode's mount -> cleanup -> mount probe so it
        // does not briefly create two concurrent event transports.
        closeTimer = setTimeout(() => {
          closeTimer = null;
          if (listeners.size === 0) disconnect();
        }, 0);
      };
    },
  };
}

const projectFileChangeHub = createProjectFileChangeHub({
  hot: import.meta.hot,
  crossTab: import.meta.hot ? null : detectBrowserCrossTab(),
});

export const subscribeProjectFileChanges = projectFileChangeHub.subscribe;
