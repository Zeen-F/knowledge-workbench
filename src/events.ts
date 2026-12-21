type EventHandler = (data: unknown) => void;
type StatusHandler = (connected: boolean) => void;

const listeners = new Map<string, Set<EventHandler>>();
const statusListeners = new Set<StatusHandler>();
let source: EventSource | null = null;
let connected = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let refCount = 0;

function sseSupported() {
  if (typeof window === "undefined") return false;
  if (typeof EventSource === "undefined") return false;
  if (window.workbench?.panel) return false;
  return /^https?:$/i.test(window.location.protocol);
}

function setConnected(next: boolean) {
  if (connected === next) return;
  connected = next;
  for (const listener of statusListeners) listener(next);
}

function dispatch(type: string, raw: string) {
  const set = listeners.get(type);
  if (!set?.size) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  for (const handler of [...set]) {
    try {
      handler(parsed);
    } catch {
      // Isolate individual listener errors from the shared stream.
    }
  }
}

function connect() {
  if (source || refCount <= 0 || !sseSupported()) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const es = new EventSource("/api/events");
  source = es;
  es.onopen = () => {
    if (source === es) setConnected(true);
  };
  es.onerror = () => {
    if (source !== es) return;
    setConnected(false);
    es.close();
    source = null;
    if (refCount > 0 && !reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, 3000);
    }
  };
  for (const eventName of ["workspace", "note-chat"]) {
    es.addEventListener(eventName, (event) => {
      dispatch(eventName, (event as MessageEvent).data);
    });
  }
}

function disconnectIfUnused() {
  if (refCount > 0) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (source) {
    source.close();
    source = null;
  }
  setConnected(false);
}

export function isServerEventsConnected() {
  return connected;
}

export function subscribeServerEventsStatus(handler: StatusHandler) {
  statusListeners.add(handler);
  handler(connected);
  return () => {
    statusListeners.delete(handler);
  };
}

export function subscribeServerEvent<T = unknown>(
  event: "workspace" | "note-chat",
  handler: (data: T) => void,
) {
  if (!sseSupported()) return () => {};
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  const wrapped: EventHandler = (data) => handler(data as T);
  set.add(wrapped);
  refCount++;
  connect();
  return () => {
    set?.delete(wrapped);
    refCount = Math.max(0, refCount - 1);
    disconnectIfUnused();
  };
}
