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
    // The core sidecar takes ~1-2s to boot on a cold app start (PGlite migrates first). If the WebView
    // fetches in that window it gets ApiUnreachableError — so retry a few times with a short backoff
    // before showing the "unreachable" panel, letting screens SELF-HEAL instead of needing a manual
    // Refresh. A genuine non-transient outage still surfaces after the attempts are exhausted.
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await run();
        setUnreachable(false);
        if (res.ok && res.data !== undefined) setData(res.data);
        else if (!res.ok) setError(res.error?.message ?? 'request failed');
        setLoading(false);
        return;
      } catch (err) {
        if (err instanceof ApiUnreachableError && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 500)); // 0.5s → 1s → 1.5s
          continue;
        }
        if (err instanceof ApiUnreachableError) setUnreachable(true);
        else setError(err instanceof Error ? err.message : 'unknown error');
        setLoading(false);
        return;
      }
    }
  }, [run]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, unreachable, error, refresh };
}
