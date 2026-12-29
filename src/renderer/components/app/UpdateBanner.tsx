import type { UpdaterState, UpdateStatus } from '@shared/types/updater';
import { AnimatePresence, motion } from 'framer-motion';
import { Download, RotateCw, WifiOff, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { heightVariants, heightVariantsReduced, usePrefersReducedMotion } from '@/lib/motion';
import { BannerBar } from './BannerBar';
import { ManualInstallActions } from './ManualInstallActions';
import { ReleaseNotesDialog } from './ReleaseNotesDialog';
import { useRestartOverlayStore } from './restartOverlayStore';
import { useRestartToUpdate } from './useRestartToUpdate';

/** 主窗口顶部更新横幅:发现新版(桌面)可看日志再下载,下载完成后提示重启(可关闭) */
export function UpdateBanner() {
  const { t } = useI18n();
  const reduceMotion = usePrefersReducedMotion();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [host, setHost] = useState<UpdaterState['host'] | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const lastInfo = useRef<UpdateStatus['info']>(undefined);
  const restart = useRestartToUpdate(host);
  // 已经在等命令结束后安装：同一位置的等待条接替横幅，不叠两条
  const installPending = useRestartOverlayStore(
    (view) => view.state?.phase === 'waiting' && view.state.exit === 'update'
  );

  useEffect(() => {
    let alive = true;
    let hostChecked = false;
    let prevStatus: UpdateStatus | null = null;
    const syncHostKind = () => {
      if (hostChecked) return;
      hostChecked = true;
      // 服务端 manual 模式不能下载,发现新版只交给设置页
      window.electronAPI.updater
        .getState()
        .then((state) => {
          if (!alive) return;
          setHost(state.host);
          if (state.status && !prevStatus) {
            prevStatus = state.status;
            setStatus(state.status);
          }
        })
        .catch(() => {});
    };
    syncHostKind();
    const off = window.electronAPI.updater.onStatus((next) => {
      const prev = prevStatus;
      prevStatus = next;
      setStatus(next);
      if (next.status !== 'checking' && next.status !== 'not-available') {
        syncHostKind();
        const sameDownloadingVersion =
          prev?.status === 'downloading' &&
          next.status === 'downloading' &&
          (next.info?.version ?? prev.info?.version) === prev.info?.version;
        if (!sameDownloadingVersion) {
          setDismissed(false);
        }
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  if (status?.status === 'not-available') {
    lastInfo.current = undefined;
  } else if (status?.info) {
    lastInfo.current = status.info;
  }
  if (!status) return null;
  // 横幅隐藏（下载失败 / 检查中 / 已关闭）时对话框照常挂着：开着的不会被卸载，关着的也不会在之后自己弹出
  const notes = (
    <ReleaseNotesDialog
      key="notes"
      open={notesOpen}
      onOpenChange={setNotesOpen}
      status={status}
      host={host}
    />
  );
  const isAvailable = status.status === 'available' && host === 'desktop';
  const isDownloading = status.status === 'downloading';
  const retryExhausted = status.status === 'error' && status.downloadRetryExhausted === true;
  const visible =
    !dismissed &&
    !installPending &&
    (status.status === 'downloaded' ||
      status.status === 'downloading' ||
      isAvailable ||
      retryExhausted);
  const version = status.info?.version;
  const isDownloaded = status.status === 'downloaded';
  const hasNotesInfo = Boolean(
    status.status !== 'not-available' && (status.info ?? lastInfo.current)
  );
  const showNotes = isDownloaded || isAvailable || (isDownloading && hasNotesInfo);
  const manualInstall = isAvailable ? status.manualInstall : undefined;

  return (
    <>
      <AnimatePresence initial={false}>
        {visible && (
          <motion.div
            key="banner"
            variants={reduceMotion ? heightVariantsReduced : heightVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="overflow-hidden"
          >
            <BannerBar>
              {retryExhausted ? (
                <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              ) : isDownloaded ? (
                <RotateCw className="h-3.5 w-3.5 shrink-0 text-blue-500" />
              ) : (
                <Download className="h-3.5 w-3.5 shrink-0 animate-pulse text-blue-500" />
              )}
              <span className="min-w-0 flex-1">
                {retryExhausted
                  ? t(
                      'Network connection is unstable: the update download kept failing, so automatic retries are paused. Check your network and click Retry.'
                    )
                  : isDownloaded
                    ? t(
                        'New version {{version}} is downloaded. Restarting waits for the current tool to finish; background commands keep running.',
                        {
                          version: version ?? '',
                        }
                      )
                    : manualInstall
                      ? t(
                          "New version {{version}} found. This local build can't install it automatically.",
                          {
                            version: version ?? '',
                          }
                        )
                      : isAvailable
                        ? t('New version {{version}} found', { version: version ?? '' })
                        : status.supersededFrom
                          ? t(
                              'Found newer version {{version}}, downloading it instead… {{percent}}%',
                              {
                                version: version ?? '',
                                percent: Math.round(status.progress?.percent ?? 0),
                              }
                            )
                          : t('Downloading update… {{percent}}%', {
                              percent: Math.round(status.progress?.percent ?? 0),
                            })}
              </span>
              {showNotes && (
                <button
                  type="button"
                  onClick={() => setNotesOpen(true)}
                  className="shrink-0 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {t('Release notes')}
                </button>
              )}
              {manualInstall && <ManualInstallActions manualInstall={manualInstall} size="xs" />}
              {isAvailable && !manualInstall && (
                <button
                  type="button"
                  onClick={() => void window.electronAPI.updater.downloadUpdate()}
                  className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t('Download update')}
                </button>
              )}
              {isDownloaded && (
                <button
                  type="button"
                  onClick={restart.request}
                  className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t('Restart to update')}
                </button>
              )}
              {retryExhausted && (
                <button
                  type="button"
                  onClick={() => void window.electronAPI.updater.checkForUpdates()}
                  className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t('Retry')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setDismissed(true)}
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                title={t('Close')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </BannerBar>
          </motion.div>
        )}
      </AnimatePresence>
      {notes}
      {restart.confirm}
    </>
  );
}
