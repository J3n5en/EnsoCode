import type { ProviderMonthlyUsage } from '@shared/usage/types';
import { useEffect, useState } from 'react';

const TTL_MS = 30_000;

const cache = new Map<
  string,
  { data: ProviderMonthlyUsage; fetchedAt: number; refreshKey: number }
>();
const inflight = new Map<string, Promise<ProviderMonthlyUsage | undefined>>();

function readMonthly(provider: string): Promise<ProviderMonthlyUsage | undefined> {
  const pending = inflight.get(provider);
  if (pending) return pending;
  const api = window.electronAPI?.usage?.providerMonthly;
  if (!api) return Promise.resolve(undefined);
  const request = api(provider)
    .then((result) => (result.ok ? result.usage : undefined))
    .catch(() => undefined)
    .finally(() => {
      inflight.delete(provider);
    });
  inflight.set(provider, request);
  return request;
}

/** 本地月用量。只在 key 与当前 provider 一致时返回，避免切账号闪出上一份数据。 */
export function useProviderMonthlyUsage(
  provider: string | undefined,
  refreshKey = 0
): ProviderMonthlyUsage | undefined {
  const [state, setState] = useState<{ key: string; data: ProviderMonthlyUsage } | undefined>(
    () => {
      if (!provider) return undefined;
      const hit = cache.get(provider);
      if (!hit || hit.refreshKey !== refreshKey || Date.now() - hit.fetchedAt >= TTL_MS) {
        return undefined;
      }
      return { key: provider, data: hit.data };
    }
  );

  useEffect(() => {
    if (!provider) return;
    const hit = cache.get(provider);
    if (hit && hit.refreshKey === refreshKey && Date.now() - hit.fetchedAt < TTL_MS) {
      setState({ key: provider, data: hit.data });
      return;
    }
    let cancelled = false;
    void readMonthly(provider).then((usage) => {
      if (!usage || cancelled) return;
      cache.set(provider, { data: usage, fetchedAt: Date.now(), refreshKey });
      setState({ key: provider, data: usage });
    });
    return () => {
      cancelled = true;
    };
  }, [provider, refreshKey]);

  return provider && state?.key === provider ? state.data : undefined;
}
