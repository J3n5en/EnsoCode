import type { LockServiceStatus } from '@shared/computer/remoteScreen';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUpCircle, Loader2, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { notifyWindowsHelperFailure } from '@/components/settings/useWindowsLockService';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { heightVariants, heightVariantsReduced, usePrefersReducedMotion } from '@/lib/motion';
import { isRemoteClient } from '@/lib/remoteClient';
import { useSettingsStore } from '@/stores/settings';
import { BannerBar } from './BannerBar';

/**
 * Windows 本地桌面端顶部横幅：已开启「Windows 系统增强服务」但版本落后于当前 EnsoCode 时，
 * 主动提醒用户一键原地更新（不打扰未开启该服务、macOS/Linux 或远端浏览器用户）。
 */
export function WinHelperUpgradeBanner() {
  const { t } = useI18n();
  const reduceMotion = usePrefersReducedMotion();
  const enabled = useSettingsStore((s) => s.remoteScreenLockView);
  const [status, setStatus] = useState<LockServiceStatus>('unsupported');
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  const isLocalWindows =
    !isRemoteClient() &&
    typeof window !== 'undefined' &&
    window.electronAPI?.env?.platform === 'win32';
  const active = isLocalWindows && enabled;

  const refresh = useCallback(async () => {
    const fn = window.electronAPI?.remoteScreen?.lockServiceStatus;
    if (!fn) return;
    try {
      setStatus(await fn());
    } catch {}
  }, []);

  useEffect(() => {
    if (!active) {
      setStatus('unsupported');
      return;
    }
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active, refresh]);

  const handleUpdate = async () => {
    const fn = window.electronAPI?.remoteScreen?.changeLockService;
    if (!fn || busy) return;
    setBusy(true);
    try {
      const result = await fn(true);
      if (result.ok) {
        addToast({
          type: 'success',
          title: t('Windows system helper service updated'),
        });
      } else {
        notifyWindowsHelperFailure(result.reason, t);
      }
      await refresh();
    } catch {
      notifyWindowsHelperFailure('failed', t);
    } finally {
      setBusy(false);
    }
  };

  const visible = active && !dismissed && status === 'outdated';

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          key="win-helper-upgrade-banner"
          data-enso="win-helper-upgrade-banner"
          variants={reduceMotion ? heightVariantsReduced : heightVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          className="overflow-hidden"
        >
          <BannerBar>
            <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span className="min-w-0 flex-1">
              {t(
                'Windows system helper service has an update available for lock screen, administrator windows, and UAC support.'
              )}
            </span>
            <button
              type="button"
              data-enso="win-helper-upgrade-action"
              disabled={busy}
              onClick={() => void handleUpdate()}
              className="flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
            >
              {busy && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{busy ? t('Updating…') : t('Update now')}</span>
            </button>
            <button
              type="button"
              data-enso="win-helper-upgrade-dismiss"
              disabled={busy}
              onClick={() => setDismissed(true)}
              className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              title={t('Close')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </BannerBar>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
