import type { LockServiceChangeResult, LockServiceStatus } from '@shared/computer/remoteScreen';
import * as React from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';

const PROBLEMS: Partial<Record<LockServiceStatus, string>> = {
  missing: 'Windows system helper service is not running',
  outdated: 'This version of EnsoCode needs an updated Windows system helper service',
  refused:
    'The Windows system helper service was set up for another Windows user or another copy of EnsoCode',
  untrusted:
    'The program answering is not the installed Windows system helper service, so no keys were sent to it',
  busy: 'Another program is connected to the Windows system helper service',
};

export const WINDOWS_HELPER_FAILURES = {
  cancelled: { title: 'Nothing changed, because administrator permission was not given' },
  blocked: {
    title: 'Windows blocked the system helper service',
    description: 'Smart App Control, security software or a company policy may not allow it.',
  },
  tampered: {
    title: 'The Windows system helper service does not match this version of EnsoCode',
    description: 'Its file may have been changed. Reinstall EnsoCode and try again.',
  },
  failed: { title: 'Could not change the Windows system helper service' },
} as const;

export function notifyWindowsHelperFailure(
  reason: Extract<LockServiceChangeResult, { ok: false }>['reason'],
  t: (key: string) => string
): void {
  const failure: { title: string; description?: string } =
    WINDOWS_HELPER_FAILURES[reason] ?? WINDOWS_HELPER_FAILURES.failed;
  addToast({
    type: reason === 'cancelled' ? 'info' : 'error',
    title: t(failure.title),
    ...(failure.description ? { description: t(failure.description) } : {}),
  });
}

/** Windows 上「Windows 系统增强服务」开着就等于装着该服务：装卸成功了开关才动 */
export function useWindowsLockService(active: boolean) {
  const { t } = useI18n();
  const setLockView = useSettingsStore((s) => s.setRemoteScreenLockView);
  const [status, setStatus] = React.useState<LockServiceStatus>('unsupported');
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    try {
      setStatus(await window.electronAPI.remoteScreen.lockServiceStatus());
    } catch {}
  }, []);
  React.useEffect(() => {
    if (!active) return;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active, refresh]);

  const change = async (on: boolean) => {
    setBusy(true);
    try {
      const result = await window.electronAPI.remoteScreen.changeLockService(on);
      if (result.ok) setLockView(on);
      else notifyWindowsHelperFailure(result.reason, t);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const problem = PROBLEMS[status];
  return {
    supported: active && status !== 'unsupported',
    status,
    outdated: status === 'outdated',
    problem: problem && !busy ? t(problem) : null,
    busy,
    change,
  };
}
