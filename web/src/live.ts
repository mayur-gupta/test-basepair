// Live data: one EventSource for the whole app, plus a hook that keeps a
// fetched resource current by folding server events into it.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ServerEvent } from '../../shared/types.ts';
import { RequestError } from './api.ts';

type Connection = { connected: boolean; generation: number };

let connection: Connection = { connected: false, generation: 0 };
const connectionListeners = new Set<() => void>();
const eventListeners = new Set<(event: ServerEvent) => void>();
let source: EventSource | null = null;

function setConnection(next: Connection) {
  connection = next;
  connectionListeners.forEach((l) => l());
}

function ensureConnected() {
  if (source) return;
  source = new EventSource('/api/events');
  // Fires on the first connect and again after every automatic reconnect.
  // Bumping `generation` makes mounted pages refetch, which covers any
  // events missed while the stream was down.
  source.onopen = () => setConnection({ connected: true, generation: connection.generation + 1 });
  source.onerror = () => {
    if (connection.connected) setConnection({ ...connection, connected: false });
  };
  source.onmessage = (message) => {
    const event = JSON.parse(message.data) as ServerEvent;
    eventListeners.forEach((l) => l(event));
  };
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
}

/**
 * Loads a resource and keeps it current.
 * `reduce` folds one server event into the data (return the same object when
 * the event is irrelevant). Events are full snapshots delivered in order, so
 * applying them in arrival order always converges on the server's state.
 */
export function useLiveResource<T>(
  key: string,
  fetcher: () => Promise<T>,
  reduce: (current: T, event: ServerEvent) => T,
): LiveResource<T> {
  const { generation } = useConnection();
  const [state, setState] = useState<{ key: string; data: T | null; error: RequestError | null }>({
    key,
    data: null,
    error: null,
  });
  const latest = useRef({ fetcher, reduce });
  latest.current = { fetcher, reduce };

  useEffect(() => {
    let cancelled = false;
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
        loaded = true;
        const data = buffered.reduce((acc, event) => latest.current.reduce(acc, event), fetched);
        setState({ key, data, error: null });
      },
      (err) => {
        if (cancelled) return;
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
  }, [key, generation]);

  // Never show the previous page's data under a new key.
  if (state.key !== key) return { data: null, error: null };
  return { data: state.data, error: state.error };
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
