import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { getAuthHeaders } from '../lib/api/auth';

interface ApiState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
}

// ── Shared auto-refresh control (WCAG 2.2 SC 2.2.2) ────────────────

let autoRefreshPaused = false;
const pauseListeners = new Set<() => void>();
const manualRefreshListeners = new Set<() => void>();

function subscribePause(listener: () => void): () => void {
  pauseListeners.add(listener);
  return () => pauseListeners.delete(listener);
}

function getPauseSnapshot(): boolean {
  return autoRefreshPaused;
}

export function setAutoRefreshPaused(paused: boolean): void {
  if (autoRefreshPaused === paused) return;
  autoRefreshPaused = paused;
  for (const listener of pauseListeners) listener();
}

export function toggleAutoRefreshPaused(): void {
  setAutoRefreshPaused(!autoRefreshPaused);
}

export function triggerManualRefresh(): void {
  for (const listener of manualRefreshListeners) listener();
}

export function useAutoRefreshControl(): {
  paused: boolean;
  togglePaused: () => void;
  refreshNow: () => void;
} {
  const paused = useSyncExternalStore(subscribePause, getPauseSnapshot, getPauseSnapshot);
  return {
    paused,
    togglePaused: toggleAutoRefreshPaused,
    refreshNow: triggerManualRefresh,
  };
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name: string }).name === 'AbortError';
}

export function useApi<T>(url: string, refreshMs = 5000): ApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const paused = useSyncExternalStore(subscribePause, getPauseSnapshot, getPauseSnapshot);

  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const clearScheduledPoll = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const runFetch = useCallback(async (scheduleNext: boolean) => {
    clearScheduledPoll();
    abortRef.current?.abort();

    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`${res.status}: ${body}`);
      }
      const json = await res.json();
      if (mountedRef.current && requestId === requestIdRef.current) {
        setData(json);
        setError(null);
      }
    } catch (err) {
      if (isAbortError(err)) return;
      if (mountedRef.current && requestId === requestIdRef.current) {
        setError(String(err));
      }
    } finally {
      if (mountedRef.current && requestId === requestIdRef.current) {
        setLoading(false);
        if (scheduleNext && !pausedRef.current && refreshMs > 0 && document.visibilityState !== 'hidden') {
          timerRef.current = setTimeout(() => {
            void runFetch(true);
          }, refreshMs);
        }
      }
    }
  }, [url, refreshMs, clearScheduledPoll]);

  const refetch = useCallback(() => {
    void runFetch(!pausedRef.current);
  }, [runFetch]);

  useEffect(() => {
    mountedRef.current = true;
    void runFetch(!pausedRef.current);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearScheduledPoll();
        abortRef.current?.abort();
      } else if (!pausedRef.current) {
        void runFetch(true);
      }
    };

    const handleManualRefresh = () => {
      void runFetch(!pausedRef.current);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    manualRefreshListeners.add(handleManualRefresh);

    return () => {
      mountedRef.current = false;
      clearScheduledPoll();
      abortRef.current?.abort();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      manualRefreshListeners.delete(handleManualRefresh);
    };
  }, [runFetch, clearScheduledPoll]);

  useEffect(() => {
    if (paused) {
      clearScheduledPoll();
    } else if (document.visibilityState !== 'hidden') {
      void runFetch(true);
    }
  }, [paused, clearScheduledPoll, runFetch]);

  return { data, loading, error, refetch };
}

/** Format an ISO timestamp as relative time */
export function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Format duration in ms to human-readable */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}
