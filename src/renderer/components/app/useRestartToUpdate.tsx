import type { UpdaterState } from '@shared/types/updater';
import { type ReactNode, useState } from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { useI18n } from '@/i18n';
import { isRemoteClient } from '@/lib/remoteClient';
import { restartToUpdate } from './restartToUpdate';

/**
 * 「重启更新」入口。远程界面连桌面宿主（宿主类型未知时也算）先确认：宿主上的 EnsoCode 会重启、连接会断开；
 * 本机与连无界面服务端时直接走优雅重启。`confirm` 要挂在调用方的界面里。
 */
export function useRestartToUpdate(host: UpdaterState['host'] | null | undefined): {
  request: () => void;
  confirm: ReactNode;
} {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const confirmFirst = isRemoteClient() && host !== 'server';
  return {
    request: () => (confirmFirst ? setOpen(true) : void restartToUpdate(t)),
    confirm: confirmFirst ? (
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t('Restart EnsoCode on the host computer to update?')}
        description={t(
          'EnsoCode on the host computer will restart. Running sessions may be interrupted, and the connection will drop briefly.'
        )}
        confirmLabel={t('Restart to update')}
        onConfirm={() => void restartToUpdate(t)}
      />
    ) : null,
  };
}
