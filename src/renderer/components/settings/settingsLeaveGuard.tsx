import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { useI18n } from '@/i18n';

/** 设置页把「离开前要确认的提示」登记给分类导航；null 表示没有未保存改动 */
const LeaveGuardContext = React.createContext<(message: string | null) => void>(() => {});

export const SettingsLeaveGuardProvider = LeaveGuardContext.Provider;

/** 页面有未保存改动时传提示文案，没有时传 null；卸载时自动撤销 */
export function useSettingsLeaveGuard(message: string | null): void {
  const register = React.useContext(LeaveGuardContext);
  React.useEffect(() => {
    register(message);
    return () => register(null);
  }, [register, message]);
}

/** 换掉带未保存改动的编辑器前先确认；message 为 null 时直接执行 */
export function useConfirmLeave(): {
  confirmLeave: (message: string | null, action: () => void) => void;
  leaveDialog: React.ReactNode;
} {
  const { t } = useI18n();
  const [pending, setPending] = React.useState<{ message: string; action: () => void } | null>(
    null
  );
  const confirmLeave = React.useCallback((message: string | null, action: () => void) => {
    if (message === null) action();
    else setPending({ message, action });
  }, []);
  const leaveDialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
      title={t('Unsaved changes')}
      description={pending?.message}
      confirmLabel={t('Discard changes')}
      onConfirm={() => pending?.action()}
    />
  );
  return { confirmLeave, leaveDialog };
}
