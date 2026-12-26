import { Monitor } from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { openScreenLive, useRemoteScreenView } from '@/stores/remoteScreen';

/** 远程控屏入口。宽屏在侧栏底栏与折叠栏，窄屏在标题栏；外观由所在行的 className 决定 */
export function RemoteScreenButton({ className }: { className?: string }) {
  const { t } = useI18n();
  const active = useRemoteScreenView() !== 'closed';
  return (
    <button
      type="button"
      data-enso="remote-screen-toggle"
      className={cn(className, active && 'text-foreground')}
      onClick={openScreenLive}
      aria-label={t('Remote desktop screen')}
      title={t('Remote desktop screen')}
    >
      <Monitor className="h-4 w-4" />
    </button>
  );
}
