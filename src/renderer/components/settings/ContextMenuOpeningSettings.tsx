import {
  type ContextMenuOpen,
  type ContextMenuOpenItem,
  contextMenuApplicationIdentity,
  isFileOpenApplicationPath,
} from '@shared/fileOpening';
import { parseWincExecutablePath, WINC_EXECUTABLE_DEFAULT } from '@shared/winc';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { SettingsButton, SettingsRow } from './kit';

export function ContextMenuOpeningSettings() {
  const { t } = useI18n();
  const items = useSettingsStore((state) => state.contextMenuOpen);
  const setContextMenuOpen = useSettingsStore((state) => state.setContextMenuOpen);
  const wincExecutablePath = useSettingsStore(
    (state) => state.wincExecutablePath ?? WINC_EXECUTABLE_DEFAULT
  );
  const setWincExecutablePath = useSettingsStore((state) => state.setWincExecutablePath);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wincDraft, setWincDraft] = useState(wincExecutablePath);
  const [wincError, setWincError] = useState<string | null>(null);
  const [wincAvailable, setWincAvailable] = useState<boolean | null>(null);
  const wincItem = items.find((item) => item.target === 'winc');
  const wincEnabled = wincItem?.enabled === true;
  const otherItems = items.filter((item) => item.target !== 'winc');

  useEffect(() => {
    setWincDraft(wincExecutablePath);
  }, [wincExecutablePath]);

  useEffect(() => {
    if (!open) return;
    // 路径改动后重新探测，确保刚保存的 portable 路径即时反映可用状态
    void wincExecutablePath;
    let alive = true;
    const probe = () => {
      const call = window.electronAPI?.projects?.openInApps;
      if (typeof call !== 'function') return;
      Promise.resolve(call())
        .then((apps) => {
          if (alive) setWincAvailable(apps.some((app) => app.id === 'winc'));
        })
        .catch(() => {
          if (alive) setWincAvailable(false);
        });
    };
    probe();
    // 路径保存后主进程异步落到运行时，再探一次更新可用状态
    const timer = setTimeout(probe, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, wincExecutablePath]);

  const nameOf = (item: ContextMenuOpenItem): string => {
    if (item.target === 'reveal') return t('File manager');
    if (item.target === 'vscode') return t('VS Code');
    if (item.target === 'winc') return t('Winc');
    return (
      item.applicationPath
        .split(/[/\\]/)
        .at(-1)
        ?.replace(/\.(exe|app)$/i, '') || item.applicationPath
    );
  };
  const enabledNames = items.filter((item) => item.enabled).map(nameOf);
  const summary = enabledNames.length
    ? `${enabledNames.slice(0, 2).join(', ')}${enabledNames.length > 2 ? ` +${enabledNames.length - 2}` : ''}`
    : t('No opening methods enabled');

  const saveItems = (next: ContextMenuOpen) => {
    if (next.length > 32) {
      addToast({
        type: 'error',
        title: t('Context menu opening'),
        description: t('You can configure up to 32 opening methods.'),
      });
      return;
    }
    setContextMenuOpen(next);
  };

  const setEnabled = (item: ContextMenuOpenItem, enabled: boolean) => {
    const current = useSettingsStore.getState().contextMenuOpen;
    setContextMenuOpen(
      current.map((entry) => (entry.id === item.id ? { ...entry, enabled } : entry))
    );
  };

  const setWincEnabled = (enabled: boolean) => {
    const current = useSettingsStore.getState().contextMenuOpen;
    const next = current.some((item) => item.target === 'winc')
      ? current.map((item) => (item.target === 'winc' ? { ...item, enabled } : item))
      : [...current, { id: 'winc', target: 'winc' as const, enabled }];
    saveItems(next);
  };

  const commitWincPath = () => {
    const value = parseWincExecutablePath(wincDraft);
    if (value === null) {
      setWincError(t('Enter winc or an absolute path to the Winc executable.'));
      return;
    }
    setWincError(null);
    setWincDraft(value);
    setWincExecutablePath?.(value);
  };

  const chooseApplication = async () => {
    setBusy(true);
    try {
      const path = await window.electronAPI.dialog.selectFile();
      if (!path) return;
      if (!isFileOpenApplicationPath(path)) {
        addToast({
          type: 'error',
          title: t('Context menu opening'),
          description: t('The selected application path is invalid.'),
        });
        return;
      }
      const current = useSettingsStore.getState().contextMenuOpen;
      const identity = contextMenuApplicationIdentity(path);
      const existing = current.find(
        (item) =>
          item.target === 'application' &&
          contextMenuApplicationIdentity(item.applicationPath) === identity
      );
      if (existing) {
        saveItems(
          current.map((item) => (item.id === existing.id ? { ...item, enabled: true } : item))
        );
        return;
      }
      saveItems([
        ...current,
        {
          id: crypto.randomUUID(),
          target: 'application',
          applicationPath: path,
          enabled: true,
        },
      ]);
    } catch (cause: unknown) {
      addToast({
        type: 'error',
        title: t('Context menu opening'),
        description: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsRow
        rowId="terminal.context-menu-opening"
        label={t('Context menu opening')}
        description={
          <>
            {t(
              'Select the opening methods shown in file link context menus. You can add multiple applications.'
            )}
            <span className="mt-0.5 block truncate" title={enabledNames.join(', ')}>
              {summary}
            </span>
          </>
        }
      >
        <SettingsButton onClick={() => setOpen(true)}>{t('Configure list')}</SettingsButton>
      </SettingsRow>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup zIndexLevel="nested">
          <DialogHeader>
            <DialogTitle>{t('Context menu opening')}</DialogTitle>
            <DialogDescription>
              {t(
                'Select the opening methods shown in file link context menus. You can add multiple applications.'
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-2">
            <div className="space-y-2 rounded-lg border border-border p-3">
              <label className="flex cursor-pointer items-center gap-3">
                <Checkbox
                  checked={wincEnabled}
                  disabled={busy}
                  aria-label={t('Winc')}
                  onCheckedChange={(enabled) => setWincEnabled(enabled === true)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">{t('Winc')}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t('Open files and folders in Winc.')}
                  </span>
                </span>
              </label>
              <Input
                value={wincDraft}
                placeholder={WINC_EXECUTABLE_DEFAULT}
                aria-label={t('Winc executable path')}
                disabled={busy}
                onChange={(event) => {
                  setWincDraft(event.target.value);
                  setWincError(null);
                }}
                onBlur={commitWincPath}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitWincPath();
                }}
              />
              <p className="text-xs text-muted-foreground">
                {t(
                  'Use winc from PATH by default. For a portable ZIP, enter the absolute path to winc or winc.exe.'
                )}
              </p>
              {wincAvailable === false && (
                <p className="text-xs text-destructive">
                  {t(
                    'Winc was not found. Install Winc and add winc to PATH, or set the path to winc or winc.exe above.'
                  )}
                </p>
              )}
              {wincError && (
                <p role="alert" className="text-xs text-destructive">
                  {wincError}
                </p>
              )}
            </div>
            {items.length === 0 && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t('No opening methods enabled')}
              </p>
            )}
            {otherItems.map((item) => {
              const name = nameOf(item);
              return (
                <div key={item.id} className="flex items-center gap-3 border-border border-b py-3">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                    <Checkbox
                      checked={item.enabled}
                      disabled={busy}
                      aria-label={name}
                      onCheckedChange={(enabled) => setEnabled(item, enabled)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm" title={name}>
                        {name}
                      </span>
                      {item.target === 'application' && (
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={item.applicationPath}
                        >
                          {item.applicationPath}
                        </span>
                      )}
                    </span>
                  </label>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      setContextMenuOpen(
                        useSettingsStore
                          .getState()
                          .contextMenuOpen.filter((entry) => entry.id !== item.id)
                      )
                    }
                  >
                    {t('Delete')}
                  </Button>
                </div>
              );
            })}
          </DialogPanel>
          <DialogFooter>
            <SettingsButton disabled={busy} onClick={() => void chooseApplication()}>
              {t('Add application')}
            </SettingsButton>
            <Button onClick={() => setOpen(false)}>{t('Close')}</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
