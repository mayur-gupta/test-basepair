// Live data: one EventSource for the whole app, plus a hook that keeps a
// fetched resource current by folding server events into it.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ServerEvent } from '../../shared/types.ts';
import { RequestError } from './api.ts';

type Connection = { connected: boolean; generation: number };

let connection: Connection = { connected: false, generation: 0 };
const connectionListeners = new Set<() => void>();
const eventListeners = new Set<(event: ServerEvent) => void>();
let source: EventSource | null = null;
const RETRY_AFTER_MS = 2000;

function setConnection(next: Connection) {
  connection = next;
  connectionListeners.forEach((l) => l());
}

function ensureConnected() {
  if (source) return;
  const stream = new EventSource('/api/events');
  source = stream;
  // Fires on the first connect and again after every automatic reconnect.
  // Bumping `generation` makes mounted pages refetch, which covers any
  // events missed while the stream was down.
  stream.onopen = () => setConnection({ connected: true, generation: connection.generation + 1 });
  stream.onerror = () => {
    if (connection.connected) setConnection({ ...connection, connected: false });
    // After a dropped connection the browser tries again by itself. After an
    // error answer (the server refusing, or something in between answering
    // for it) it gives up for good, so start a new stream ourselves.
    if (stream.readyState === EventSource.CLOSED && source === stream) {
      source = null;
      setTimeout(() => {
        if (connectionListeners.size > 0) ensureConnected();
      }, RETRY_AFTER_MS);
    }
  };
  stream.onmessage = (message) => {
    const event = JSON.parse(message.data) as ServerEvent;
    eventListeners.forEach((l) => l(event));
  };
}

function disconnect() {
  source?.close();
  source = null;
  if (connection.connected) setConnection({ ...connection, connected: false });
}

// A page that is left for another address would otherwise keep its stream
// open (browsers allow only about six connections per site), so close it on
// the way out. A page brought back by the back button may be restored exactly
// as it was left, without loading again; `pageshow` reopens the stream, and
// the reconnect makes mounted pages refetch as after any other drop.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', () => {
    if (connectionListeners.size > 0) ensureConnected();
  });
}

function subscribeConnection(listener: () => void) {
  ensureConnected();
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

export function useConnection(): Connection {
  return useSyncExternalStore(subscribeConnection, () => connection);
}

export interface LiveResource<T> {
  data: T | null;
  error: RequestError | null;
  /** True while `data` is still what the previous key loaded (only with `keepPrevious`). */
  stale: boolean;
  /**
   * Fetches the resource again, as a reconnect does: what is on screen stays
   * until the answer arrives. Does nothing while a fetch is already under way.
   */
  refetch: () => void;
}

/**
 * Loads a resource and keeps it current.
 * `reduce` folds one server event into the data (return the same object when
 * the event is irrelevant). Events are full snapshots delivered in order, so
 * applying them in arrival order always converges on the server's state.
 *
 * When `key` changes the old data is dropped until the new data arrives.
 * `keepPrevious` hands it back instead, marked `stale`, for a view that would
 * rather stay on screen than blink (the pages of a list). Stale data is not
 * updated by events.
 */
export function useLiveResource<T>(
  key: string,
  fetcher: () => Promise<T>,
  reduce: (current: T, event: ServerEvent) => T,
  { keepPrevious = false }: { keepPrevious?: boolean } = {},
): LiveResource<T> {
  const { generation } = useConnection();
  const [state, setState] = useState<{ key: string; data: T | null; error: RequestError | null }>({
    key,
    data: null,
    error: null,
  });
  const latest = useRef({ fetcher, reduce });
  latest.current = { fetcher, reduce };
  // Counts the fetches a page asked for itself; a new number runs the effect
  // below again, exactly as a new connection generation does.
  const [refetches, setRefetches] = useState(0);
  const fetching = useRef(false);
  const refetch = useCallback(() => {
    if (!fetching.current) setRefetches((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetching.current = true;
    let loaded = false;
    const buffered: ServerEvent[] = [];

    const onEvent = (event: ServerEvent) => {
      if (!loaded) return void buffered.push(event);
      setState((s) => (s.data === null ? s : { ...s, data: latest.current.reduce(s.data, event) }));
    };
    eventListeners.add(onEvent);

    latest.current.fetcher().then(
      (fetched) => {
        if (cancelled) return;
        fetching.current = false;
        loaded = true;
        const data = buffered.reduce((acc, event) => latest.current.reduce(acc, event), fetched);
        setState({ key, data, error: null });
      },
      (err) => {
        if (cancelled) return;
        fetching.current = false;
        const error = err instanceof RequestError ? err : new RequestError(String(err), 0);
        // If a background refresh cannot reach the server, keep showing what
        // we have. Any real answer (such as "not found") replaces it.
        setState((s) => (error.status === 0 && s.key === key && s.data !== null ? s : { key, data: null, error }));
      },
    );

    return () => {
      cancelled = true;
      eventListeners.delete(onEvent);
    };
  }, [key, generation, refetches]);

  // Never show the previous page's data under a new key, unless asked to.
  if (state.key !== key) return { data: keepPrevious ? state.data : null, error: null, stale: keepPrevious && state.data !== null, refetch };
  return { data: state.data, error: state.error, stale: false, refetch };
}

/**
 * Holds the error of the last user action. A "could not reach the server"
 * error is dropped once the connection is back, since it no longer applies.
 */
export function useActionError(): [RequestError | null, (error: RequestError | null) => void] {
  const { connected } = useConnection();
  const [error, setError] = useState<RequestError | null>(null);
  useEffect(() => {
    if (connected) setError((current) => (current?.status === 0 ? null : current));
  }, [connected]);
  return [error, setError];
}

/** Re-renders on an interval while `active`, for ticking durations. */
export function useNow(active: boolean, intervalMs = 250): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}
