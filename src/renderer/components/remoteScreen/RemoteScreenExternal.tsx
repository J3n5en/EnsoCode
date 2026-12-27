import { Monitor } from 'lucide-react';
import { useI18n } from '@/i18n';
import { Z_INDEX } from '@/lib/z-index';
import { closeScreenLive } from '@/stores/remoteScreen';

/**
 * 独立控屏窗口开着时主界面显示这里。
 * 不再挂第二份 ScreenLiveView：同一时间只有一个 viewer 在连线、只有一份画面。
 */
export function RemoteScreenExternal() {
  const { t } = useI18n();
  return (
    <div
      data-enso="remote-screen-external"
      className="no-drag fixed inset-0 flex items-center justify-center bg-black p-6 text-white"
      style={{ zIndex: Z_INDEX.MODAL_CONTENT }}
    >
      <div className="flex max-w-sm flex-col items-center gap-4 rounded-2xl border border-white/15 bg-white/5 px-6 py-7 text-center">
        <Monitor className="h-7 w-7 text-white/80" aria-hidden="true" />
        <p className="text-sm leading-6 text-white/85">
          {t('Remote desktop is open in its own window')}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <button
            type="button"
            data-enso="remote-screen-show"
            onClick={() => void window.electronAPI?.window.openRemoteScreen?.().catch(() => {})}
            className="rounded-md bg-white px-3 py-1.5 text-xs font-medium text-black hover:bg-white/90"
          >
            {t('Show remote desktop window')}
          </button>
          <button
            type="button"
            data-enso="remote-screen-close"
            onClick={closeScreenLive}
            className="rounded-md bg-white/10 px-3 py-1.5 text-xs font-medium text-white/85 hover:bg-white/15"
          >
            {t('Close remote desktop')}
          </button>
        </div>
      </div>
    </div>
  );
}
