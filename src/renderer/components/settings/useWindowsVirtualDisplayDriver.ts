import type { VirtualDisplayDriverStatus } from '@shared/computer/remoteScreen';
import * as React from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';

const FAILURES = {
  cancelled: { title: 'Nothing changed, because administrator permission was not given' },
  'download-failed': {
    title: 'Could not download the virtual display driver',
    description: 'Check your internet connection and try again.',
  },
  tampered: {
    title: 'The downloaded virtual display driver did not match the expected checksum',
    description: 'The download may be incomplete or corrupted. Try again later.',
  },
  failed: { title: 'Could not change the virtual display driver' },
} as const;

/** Windows 专属虚拟屏驱动（SudoVDA）状态查询与一键装卸 */
export function useWindowsVirtualDisplayDriver(active: boolean) {
  const { t } = useI18n();
  const [status, setStatus] = React.useState<VirtualDisplayDriverStatus>('unsupported');
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    const fn = window.electronAPI.remoteScreen?.virtualDisplayDriverStatus;
    if (typeof fn !== 'function') {
      setStatus('unsupported');
      return;
    }
    setStatus(await fn());
  }, []);

  React.useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const change = async (on: boolean) => {
    const fn = window.electronAPI.remoteScreen?.changeVirtualDisplayDriver;
    if (typeof fn !== 'function') return;
    setBusy(true);
    try {
      const result = await fn(on);
      if (!result.ok) {
        const failure: { title: string; description?: string } = FAILURES[result.reason];
        addToast({
          type: result.reason === 'cancelled' ? 'info' : 'error',
          title: t(failure.title),
          ...(failure.description ? { description: t(failure.description) } : {}),
        });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return {
    supported: active && status !== 'unsupported',
    installed: status === 'installed',
    busy,
    change,
  };
}
