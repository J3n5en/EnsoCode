import { Maximize2, Minimize2, PanelRight, X } from 'lucide-react';
import { useI18n } from '@/i18n';

/** 顶栏行右上角的收起/展开按钮：常显面板图标，只显示图标不显示文字 */
export function SidePanelCollapseButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-muted"
      onClick={onClick}
      aria-label={t('Toggle side panel')}
      title={t('Toggle side panel')}
    >
      <PanelRight aria-hidden className="h-4 w-4" />
    </button>
  );
}

/** 顶栏行右上角的全屏/退出全屏按钮：只显示图标，保留 Tooltip 与 aria-label */
export function SidePanelFullscreenButton({
  fullscreen,
  onClick,
}: {
  fullscreen: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const label = fullscreen ? t('Exit side panel fullscreen') : t('Expand side panel');
  return (
    <button
      type="button"
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      {fullscreen ? (
        <Minimize2 aria-hidden className="h-3.5 w-3.5" />
      ) : (
        <Maximize2 aria-hidden className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

/** 窄屏右侧面板全屏盖住工作区：标题行右端给一个明确的关闭入口 */
export function SidePanelCloseButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-muted"
      onClick={onClick}
      aria-label={t('Close side panel')}
      title={t('Close side panel')}
    >
      <X aria-hidden className="h-4 w-4" />
    </button>
  );
}
