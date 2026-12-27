import { Monitor } from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { focusScreenLive, openScreenLive, useRemoteScreenView } from '@/stores/remoteScreen';

/**
 * 远程控屏入口。宽屏在侧栏底栏与折叠栏，窄屏在标题栏；外观由所在行的 className 决定。
 * 独立窗口开着时入口只加一个小圆点（不接管主界面），点它聚焦那扇窗。
 */
export function RemoteScreenButton({ className }: { className?: string }) {
  const { t } = useI18n();
  const view = useRemoteScreenView();
  const active = view !== 'closed';
  const external = view === 'external';
  const label = external ? t('Show remote desktop window') : t('Remote desktop screen');
  return (
    <button
      type="button"
      data-enso="remote-screen-toggle"
      data-state={external ? 'window' : active ? 'embedded' : 'closed'}
      className={cn(className, 'relative', active && 'text-foreground')}
      onClick={external ? focusScreenLive : openScreenLive}
      aria-label={label}
      title={label}
    >
      <Monitor className="h-4 w-4" />
      {external && (
        <span
          aria-hidden
          data-enso="remote-screen-running-dot"
          className="absolute top-1 right-1 size-1.5 rounded-full bg-emerald-400"
        />
      )}
    </button>
  );
}
