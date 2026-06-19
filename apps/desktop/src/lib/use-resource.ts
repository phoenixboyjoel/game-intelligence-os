import { useCallback, useEffect, useState } from 'react';
import { ApiUnreachableError, type ApiResponse } from './api';

/**
 * Shared data-fetching hook for the read screens (Evidence Library pattern, generalized). Tracks the
 * three states every trust-instrumented screen needs — loading, core-unreachable, and API error —
 * so screens render honest empty/error states instead of blank panels. Re-runs when `deps` change.
 */
export interface ResourceState<T> {
  data: T | null;
  loading: boolean;
  unreachable: boolean;
  error: string | null;
  refresh: () => void;
}

export function useResource<T>(
  fetcher: () => Promise<ApiResponse<T>>,
  deps: readonly unknown[] = [],
): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The fetcher is intentionally re-created by callers per deps; we key the effect on deps.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fetcher, deps);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await run();
      setUnreachable(false);
      if (res.ok && res.data !== undefined) {
        setData(res.data);
      } else if (!res.ok) {
        setError(res.error?.message ?? 'request failed');
      }
    } catch (err) {
      if (err instanceof ApiUnreachableError) setUnreachable(true);
      else setError(err instanceof Error ? err.message : 'unknown error');
    } finally {
      setLoading(false);
    }
  }, [run]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, unreachable, error, refresh };
}
