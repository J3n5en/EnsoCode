import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { useEffect, useState } from 'react';

export function useRemoteLink(): RemoteLinkStatus | null {
  const remote = window.electronAPI?.remote;
  const [status, setStatus] = useState<RemoteLinkStatus | null>(null);
  useEffect(() => {
    if (!remote?.linkStatus || !remote.onLinkStatus) return;
    setStatus(remote.linkStatus());
    return remote.onLinkStatus(setStatus);
  }, [remote]);
  return status;
}
