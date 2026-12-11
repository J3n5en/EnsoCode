import type { OauthProviderInfo } from '@shared/types';
import { useEffect, useState } from 'react';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';

export function useOauthProviderInfos(): OauthProviderInfo[] {
  const revision = useOauthCredentialStore((state) => state.snapshot.revision);
  const [state, setState] = useState<{ revision: number; infos: OauthProviderInfo[] }>({
    revision: -1,
    infos: [],
  });

  useEffect(() => {
    const listOauth = window.electronAPI?.providers?.listOauth;
    if (typeof listOauth !== 'function') return;
    let cancelled = false;
    void listOauth()
      .then((infos) => {
        if (!cancelled) setState({ revision, infos });
      })
      .catch(() => {
        if (!cancelled) setState({ revision, infos: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [revision]);

  return state.infos;
}
