import {
  APP_ICON_MAX_SOURCE_BYTES,
  APP_ICON_MIN_SOURCE_EDGE,
  APP_ICON_SOURCE_EXTENSIONS,
  type AppIconRejectReason,
  type AppIconResult,
  type AppIconState,
} from '@shared/appIcon';
import { ImageIcon } from 'lucide-react';
import * as React from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { isRemoteClient } from '@/lib/remoteClient';
import { SettingsButton, SettingsRow, SettingsSection } from './kit';

const DEFAULT_STATE: AppIconState = { custom: false, preview: null };

/** 换的是本机运行中的 Dock / 窗口图标；远程客户端看的是宿主，不提供入口 */
export function AppIconSection() {
  const { t } = useI18n();
  const remote = isRemoteClient();
  const [state, setState] = React.useState<AppIconState>(DEFAULT_STATE);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (remote) return;
    let alive = true;
    const refresh = () => {
      window.electronAPI.appIcon.get().then(
        (next) => {
          if (alive) setState(next);
        },
        () => {}
      );
    };
    refresh();
    const unsubscribe = window.electronAPI.appIcon.onChanged(refresh);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [remote]);

  if (remote) return null;

  const rejections: Record<AppIconRejectReason, string> = {
    empty: t('The image file is empty.'),
    'too-large': t('The image is larger than {{mb}} MB.', {
      mb: APP_ICON_MAX_SOURCE_BYTES / 1024 / 1024,
    }),
    'unsupported-format': t('Only PNG and JPEG images are supported.'),
    'too-small': t('The image must be at least {{edge}} × {{edge}} pixels.', {
      edge: APP_ICON_MIN_SOURCE_EDGE,
    }),
    unreadable: t('The image could not be read.'),
    'unsupported-host': t('Custom app icons are only available in the desktop app.'),
    'not-found': t('The image file could not be found.'),
  };

  const fail = (description: string) =>
    addToast({ type: 'error', title: t('Could not change the app icon'), description });

  const run = async (action: () => Promise<AppIconResult | null>) => {
    setBusy(true);
    try {
      const result = await action();
      if (!result) return;
      if (result.ok) setState(result.state);
      else fail(rejections[result.reason]);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const choose = () =>
    run(async () => {
      const path = await window.electronAPI.dialog.selectFile(APP_ICON_SOURCE_EXTENSIONS);
      return path ? window.electronAPI.appIcon.setFromPath(path) : null;
    });

  const reset = () => run(() => window.electronAPI.appIcon.reset());

  const limits = t(
    'PNG or JPEG, at least {{edge}} × {{edge}} px, up to {{mb}} MB. It is center-cropped to a rounded square.',
    { edge: APP_ICON_MIN_SOURCE_EDGE, mb: APP_ICON_MAX_SOURCE_BYTES / 1024 / 1024 }
  );
  const windowsNote =
    window.electronAPI.env.platform === 'win32'
      ? t('The installed Windows app keeps its taskbar icon.')
      : null;

  return (
    <SettingsSection
      rowId="appearance.appIcon"
      title={t('App icon')}
      description={t('Changes the icon of the running app; the installed app is not modified')}
    >
      <SettingsRow
        rowId="appearance.appIcon.custom"
        leading={
          state.preview ? (
            <img src={state.preview} alt={t('Custom app icon')} className="size-10 shrink-0" />
          ) : (
            <span
              data-testid="app-icon-placeholder"
              className="flex size-10 shrink-0 items-center justify-center rounded-[22%] bg-muted text-muted-foreground"
            >
              <ImageIcon className="size-4" />
            </span>
          )
        }
        label={state.custom ? t('Custom icon') : t('Default icon')}
        description={windowsNote ? `${limits} ${windowsNote}` : limits}
      >
        <SettingsButton disabled={busy} onClick={() => void choose()}>
          {t('Choose image…')}
        </SettingsButton>
        <SettingsButton disabled={busy || !state.custom} onClick={() => void reset()}>
          {t('Reset to default')}
        </SettingsButton>
      </SettingsRow>
    </SettingsSection>
  );
}
