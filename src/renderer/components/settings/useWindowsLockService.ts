import type { LockServiceStatus } from '@shared/computer/remoteScreen';
import * as React from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';

const PROBLEMS: Partial<Record<LockServiceStatus, string>> = {
  missing: 'The lock screen component is not running',
  outdated: 'This version of EnsoCode needs an updated lock screen component',
  refused:
    'The lock screen component was set up for another Windows user or another copy of EnsoCode',
  untrusted:
    'The program answering is not the installed lock screen component, so no keys were sent to it',
  busy: 'Another program is connected to the lock screen component',
};

const FAILURES = {
  cancelled: { title: 'Nothing changed, because administrator permission was not given' },
  blocked: {
    title: 'Windows blocked the lock screen component',
    description: 'Smart App Control, security software or a company policy may not allow it.',
  },
  tampered: {
    title: 'The lock screen component does not match this version of EnsoCode',
    description: 'Its file may have been changed. Reinstall EnsoCode and try again.',
  },
  failed: { title: 'Could not change the lock screen component' },
} as const;

/** Windows 上「锁屏时查看画面」开着就等于装着锁屏组件：装卸成功了开关才动 */
export function useWindowsLockService(active: boolean) {
  const { t } = useI18n();
  const setLockView = useSettingsStore((s) => s.setRemoteScreenLockView);
  const [status, setStatus] = React.useState<LockServiceStatus>('unsupported');
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setStatus(await window.electronAPI.remoteScreen.lockServiceStatus());
  }, []);
  React.useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const change = async (on: boolean) => {
    setBusy(true);
    try {
      const result = await window.electronAPI.remoteScreen.changeLockService(on);
      if (result.ok) setLockView(on);
      else {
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

  const problem = PROBLEMS[status];
  return {
    supported: active && status !== 'unsupported',
    problem: problem && !busy ? t(problem) : null,
    busy,
    change,
  };
}
