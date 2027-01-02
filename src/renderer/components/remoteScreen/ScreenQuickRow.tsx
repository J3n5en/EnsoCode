import type {
  RemoteScreenClipboardReadResult,
  RemoteScreenModifier,
} from '@shared/computer/remoteScreen';
import {
  AlertCircle,
  Check,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Loader2,
  Send,
  X,
} from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { isImeKeyEvent } from './ScreenLiveKeyboard';
import { tryReadNativeClipboard, tryWriteNativeClipboard } from './screenNativeHost';

export interface ScreenQuickRowProps {
  platform: string; // 'darwin' | 'win32' | 'linux' | ...
  onSendKey: (key: string, modifiers?: RemoteScreenModifier[]) => void;
  onClipboardPaste: (text: string, paste: boolean) => Promise<boolean> | boolean;
  onClipboardRead: () => Promise<RemoteScreenClipboardReadResult>;
  /** 手机上按键要够大，手指才点得准 */
  compact?: boolean;
  /** 键盘开着时和它的按键排成一行：start、end 固定在两头，keys 接替 Esc、Tab */
  keyboard?: { start: ReactNode; keys: ReactNode; end: ReactNode };
}

interface QuickShortcut {
  id: string;
  label: string;
  title: string;
  key: string;
  modifiers?: RemoteScreenModifier[];
}

type ClipboardPanel =
  | { kind: 'closed' }
  | { kind: 'paste-fallback' }
  | { kind: 'pulled'; text: string; copiedToPhone: boolean };

type ClipboardBusy = 'idle' | 'pasting' | 'pulling';

interface ClipboardNotice {
  id: number;
  tone: 'success' | 'error';
  message: string;
}

const NOTICE_TIMEOUT_MS = 2500;

function buildQuickShortcuts(platform: string, t: TFunction): readonly QuickShortcut[] {
  const isDarwin = platform === 'darwin';
  const primaryMod: RemoteScreenModifier = isDarwin ? 'cmd' : 'ctrl';
  const primaryPrefix = isDarwin ? '⌘' : 'Ctrl+';

  return [
    { id: 'esc', label: 'Esc', title: 'Esc', key: 'Escape' },
    { id: 'tab', label: 'Tab', title: 'Tab', key: 'Tab' },
    {
      id: 'copy',
      label: `${primaryPrefix}C`,
      title: t('Copy'),
      key: 'c',
      modifiers: [primaryMod],
    },
    {
      id: 'paste',
      label: `${primaryPrefix}V`,
      title: t('Paste'),
      key: 'v',
      modifiers: [primaryMod],
    },
    {
      id: 'undo',
      label: `${primaryPrefix}Z`,
      title: t('Undo'),
      key: 'z',
      modifiers: [primaryMod],
    },
    isDarwin
      ? {
          id: 'search',
          label: '⌘Space',
          title: t('Spotlight'),
          key: 'space',
          modifiers: ['cmd'],
        }
      : {
          id: 'search',
          label: 'Ctrl+Esc',
          title: t('Search'),
          key: 'Escape',
          modifiers: ['ctrl'],
        },
    {
      id: 'interrupt',
      label: '⌃C',
      title: t('Interrupt'),
      key: 'c',
      modifiers: ['ctrl'],
    },
    isDarwin
      ? { id: 'back', label: '⌘[', title: t('Back'), key: '[', modifiers: ['cmd'] }
      : { id: 'back', label: 'Alt+←', title: t('Back'), key: 'ArrowLeft', modifiers: ['alt'] },
    isDarwin
      ? { id: 'forward', label: '⌘]', title: t('Forward'), key: ']', modifiers: ['cmd'] }
      : {
          id: 'forward',
          label: 'Alt+→',
          title: t('Forward'),
          key: 'ArrowRight',
          modifiers: ['alt'],
        },
    {
      id: 'reload',
      label: `${primaryPrefix}R`,
      title: t('Reload'),
      key: 'r',
      modifiers: [primaryMod],
    },
  ];
}

async function readBrowserClipboard(): Promise<string | null> {
  const native = await tryReadNativeClipboard();
  if (native.handled) {
    return native.payload?.text ?? null;
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clipboard || typeof clipboard.readText !== 'function') return null;
  try {
    return await clipboard.readText();
  } catch {
    return null;
  }
}

async function writeBrowserClipboard(text: string): Promise<boolean> {
  if (await tryWriteNativeClipboard({ text })) {
    return true;
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for user-gesture copy clicks
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export function ScreenQuickRow({
  platform,
  onSendKey,
  onClipboardPaste,
  onClipboardRead,
  compact,
  keyboard,
}: ScreenQuickRowProps) {
  const { t } = useI18n();
  const isDarwin = platform === 'darwin';
  const pasteShortcut = isDarwin ? '⌘V' : 'Ctrl+V';

  const shortcuts = useMemo(() => buildQuickShortcuts(platform, t), [platform, t]);
  const shownShortcuts = keyboard ? shortcuts.filter((item) => item.modifiers) : shortcuts;
  const keySize = compact ? 'h-[40px] min-w-[40px]' : 'h-8';

  const [panel, setPanel] = useState<ClipboardPanel>({ kind: 'closed' });
  const [busy, setBusy] = useState<ClipboardBusy>('idle');
  const [draft, setDraft] = useState('');
  const [pasteAfterCopy, setPasteAfterCopy] = useState(true);
  const [notice, setNotice] = useState<ClipboardNotice | null>(null);

  const mountedRef = useRef(true);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (panel.kind === 'paste-fallback') {
      fallbackInputRef.current?.focus();
    }
  }, [panel.kind]);

  const showNotice = useCallback((tone: 'success' | 'error', message: string) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setNotice({ id: Date.now(), tone, message });
    noticeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setNotice(null);
    }, NOTICE_TIMEOUT_MS);
  }, []);

  const clearNotice = useCallback(() => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(null);
  }, []);

  const submitClipboardText = useCallback(
    async (text: string, paste: boolean): Promise<boolean> => {
      setBusy('pasting');
      try {
        const ok = await onClipboardPaste(text, paste);
        if (!mountedRef.current) return false;
        if (ok) {
          showNotice(
            'success',
            paste ? t('Pasted to remote computer') : t('Copied to remote clipboard')
          );
          return true;
        }
        showNotice('error', t('Clipboard transfer failed'));
        return false;
      } catch {
        if (mountedRef.current) {
          showNotice('error', t('Clipboard transfer failed'));
        }
        return false;
      } finally {
        if (mountedRef.current) setBusy('idle');
      }
    },
    [onClipboardPaste, showNotice, t]
  );

  const handlePasteFromPhone = useCallback(async () => {
    if (busy !== 'idle') return;
    if (panel.kind === 'paste-fallback') {
      setPanel({ kind: 'closed' });
      return;
    }
    clearNotice();
    const text = await readBrowserClipboard();
    if (!mountedRef.current) return;
    if (!text) {
      setPanel({ kind: 'paste-fallback' });
      return;
    }
    const ok = await submitClipboardText(text, true);
    if (ok && mountedRef.current) {
      setPanel({ kind: 'closed' });
    }
  }, [busy, clearNotice, panel.kind, submitClipboardText]);

  const handleFallbackSubmit = useCallback(
    async (ev?: FormEvent) => {
      ev?.preventDefault();
      if (!draft || busy !== 'idle') return;
      const ok = await submitClipboardText(draft, pasteAfterCopy);
      if (ok && mountedRef.current) {
        setDraft('');
        setPanel({ kind: 'closed' });
      }
    },
    [busy, draft, pasteAfterCopy, submitClipboardText]
  );

  const handleFallbackKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !isImeKeyEvent(ev.nativeEvent)) {
        ev.preventDefault();
        void handleFallbackSubmit();
      }
    },
    [handleFallbackSubmit]
  );

  const handlePullDesktopClipboard = useCallback(async () => {
    if (busy !== 'idle') return;
    clearNotice();
    setBusy('pulling');
    try {
      const res = await onClipboardRead();
      if (!mountedRef.current) return;
      if (!res.ok) {
        showNotice('error', res.error || t('Failed to read remote clipboard'));
        return;
      }
      if (res.text.length === 0) {
        setPanel({ kind: 'closed' });
        showNotice('error', t('Remote clipboard is empty'));
        return;
      }
      let copiedToPhone = await tryWriteNativeClipboard({ text: res.text });
      if (!copiedToPhone) {
        const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
        if (clipboard && typeof clipboard.writeText === 'function') {
          try {
            await clipboard.writeText(res.text);
            copiedToPhone = true;
          } catch {
            copiedToPhone = false;
          }
        }
      }
      if (!mountedRef.current) return;
      setPanel({ kind: 'pulled', text: res.text, copiedToPhone });
    } catch {
      if (mountedRef.current) {
        showNotice('error', t('Failed to read remote clipboard'));
      }
    } finally {
      if (mountedRef.current) setBusy('idle');
    }
  }, [busy, clearNotice, onClipboardRead, showNotice, t]);

  const handleManualCopyPulled = useCallback(async () => {
    if (panel.kind !== 'pulled') return;
    const copied = await writeBrowserClipboard(panel.text);
    if (!mountedRef.current) return;
    if (copied) {
      setPanel({ kind: 'pulled', text: panel.text, copiedToPhone: true });
    } else {
      showNotice('error', t('Clipboard transfer failed'));
    }
  }, [panel, showNotice, t]);

  return (
    <div
      data-enso="screen-quick-row"
      onPointerDown={(ev) => ev.stopPropagation()}
      className="border-t border-white/10 bg-neutral-950/95 text-white backdrop-blur select-none"
    >
      {/* Inline paste fallback drawer */}
      {panel.kind === 'paste-fallback' && (
        <form
          data-enso="screen-clipboard-fallback"
          onSubmit={(ev) => void handleFallbackSubmit(ev)}
          className="border-b border-white/10 bg-white/[0.04] px-2.5 py-2"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-enso="screen-clipboard-mode-paste"
                aria-pressed={pasteAfterCopy}
                onClick={() => setPasteAfterCopy(true)}
                className={cn(
                  'touch-manipulation rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                  pasteAfterCopy
                    ? 'bg-sky-500 text-white'
                    : 'bg-white/10 text-white/75 hover:bg-white/15'
                )}
              >
                {t('Paste & {{shortcut}}', { shortcut: pasteShortcut })}
              </button>
              <button
                type="button"
                data-enso="screen-clipboard-mode-copy"
                aria-pressed={!pasteAfterCopy}
                onClick={() => setPasteAfterCopy(false)}
                className={cn(
                  'touch-manipulation rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                  !pasteAfterCopy
                    ? 'bg-sky-500 text-white'
                    : 'bg-white/10 text-white/75 hover:bg-white/15'
                )}
              >
                {t('Copy only')}
              </button>
            </div>
            <button
              type="button"
              onClick={() => setPanel({ kind: 'closed' })}
              className="flex h-6 w-6 items-center justify-center rounded text-white/60 hover:bg-white/10 hover:text-white"
              aria-label={t('Dismiss')}
              title={t('Dismiss')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-end gap-1.5">
            <textarea
              ref={fallbackInputRef}
              data-enso="screen-clipboard-fallback-input"
              rows={2}
              value={draft}
              onChange={(ev) => setDraft(ev.target.value)}
              onKeyDown={handleFallbackKeyDown}
              placeholder={t('Paste text to send to the remote computer…')}
              className="min-h-8 max-h-24 min-w-0 flex-1 resize-none rounded-md border border-white/15 bg-white/10 px-2.5 py-1.5 text-xs text-white placeholder:text-white/45 focus:border-sky-400 focus:outline-none select-text"
            />
            <button
              type="submit"
              data-enso="screen-clipboard-fallback-send"
              disabled={!draft || busy !== 'idle'}
              className="flex h-8 shrink-0 touch-manipulation items-center gap-1 rounded-md bg-sky-500 px-2.5 text-xs font-medium text-white transition-colors hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40"
              aria-label={t('Send')}
            >
              {busy === 'pasting' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>{t('Send')}</span>
            </button>
          </div>
        </form>
      )}

      {/* Pulled desktop clipboard preview chip */}
      {panel.kind === 'pulled' && (
        <div
          data-enso="screen-clipboard-preview"
          className="flex items-center gap-2 border-b border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs"
        >
          {panel.copiedToPhone ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          )}
          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-medium text-white/60">
              {panel.copiedToPhone
                ? t('Copied to local clipboard')
                : t('Tap Copy to save on this device')}
            </p>
            <p
              data-enso="screen-clipboard-preview-text"
              className="truncate font-mono text-[11px] text-white/90 select-text"
            >
              {panel.text}
            </p>
          </div>
          {!panel.copiedToPhone && (
            <button
              type="button"
              data-enso="screen-clipboard-preview-copy"
              onClick={() => void handleManualCopyPulled()}
              className="flex h-7 shrink-0 touch-manipulation items-center gap-1 rounded-md bg-sky-500 px-2 text-[11px] font-medium text-white hover:bg-sky-400"
            >
              <Copy className="h-3 w-3" />
              <span>{t('Copy')}</span>
            </button>
          )}
          <button
            type="button"
            data-enso="screen-clipboard-preview-dismiss"
            onClick={() => setPanel({ kind: 'closed' })}
            className="flex h-7 w-7 shrink-0 touch-manipulation items-center justify-center rounded-md text-white/65 hover:bg-white/10 hover:text-white"
            aria-label={t('Dismiss')}
            title={t('Dismiss')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Brief inline status feedback */}
      {notice && (
        <div
          data-enso="screen-clipboard-status"
          data-tone={notice.tone}
          role="status"
          className={cn(
            'flex items-center justify-between gap-2 border-b border-white/10 px-2.5 py-1 text-[11px]',
            notice.tone === 'success'
              ? 'bg-emerald-500/15 text-emerald-200'
              : 'bg-amber-500/15 text-amber-200'
          )}
        >
          <span className="truncate">{notice.message}</span>
          <button
            type="button"
            onClick={clearNotice}
            className="shrink-0 rounded p-0.5 text-current/75 hover:bg-white/10"
            aria-label={t('Dismiss')}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Horizontal scrollable touch bar */}
      <div
        // 点快捷键不能让输入框失焦，否则软键盘会收掉
        onMouseDown={keyboard && ((ev) => ev.preventDefault())}
        className={cn('flex items-center', compact ? 'gap-1.5 px-1.5 py-1' : 'contents')}
      >
        {keyboard?.start}
        <div
          className={cn(
            'flex min-w-0 flex-1 items-center overflow-x-auto',
            compact
              ? 'gap-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
              : 'gap-1.5 px-2 py-1.5'
          )}
        >
          {keyboard?.keys}
          {shownShortcuts.map((item) => (
            <button
              key={item.id}
              type="button"
              data-enso={`screen-quick-key-${item.id}`}
              onClick={() =>
                item.modifiers ? onSendKey(item.key, item.modifiers) : onSendKey(item.key)
              }
              title={item.title}
              aria-label={item.title}
              className={cn(
                'flex shrink-0 touch-manipulation items-center justify-center rounded-lg border border-white/10 bg-white/10 px-2.5 font-mono text-xs font-medium text-white/90 transition-colors hover:bg-white/15 active:bg-white/25',
                keySize
              )}
            >
              {item.label}
            </button>
          ))}

          <div className="mx-0.5 h-5 w-px shrink-0 bg-white/15" aria-hidden="true" />

          <button
            type="button"
            data-enso="screen-clipboard-paste"
            disabled={busy !== 'idle'}
            onClick={() => void handlePasteFromPhone()}
            title={t('Paste local clipboard')}
            aria-label={t('Paste local clipboard')}
            aria-expanded={panel.kind === 'paste-fallback'}
            className={cn(
              keySize,
              'flex shrink-0 touch-manipulation items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:opacity-50',
              panel.kind === 'paste-fallback'
                ? 'border-sky-400/50 bg-sky-500 text-white'
                : 'border-white/10 bg-white/10 text-white/90 hover:bg-white/15 active:bg-white/25'
            )}
          >
            {busy === 'pasting' ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <ClipboardPaste className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{t('Paste local clipboard')}</span>
          </button>

          <button
            type="button"
            data-enso="screen-clipboard-pull"
            aria-expanded={panel.kind === 'pulled'}
            disabled={busy !== 'idle'}
            onClick={() => void handlePullDesktopClipboard()}
            title={t('Pull remote clipboard')}
            aria-label={t('Pull remote clipboard')}
            className={cn(
              keySize,
              'flex shrink-0 touch-manipulation items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:opacity-50',
              panel.kind === 'pulled'
                ? 'border-sky-400/50 bg-sky-500/25 text-sky-100'
                : 'border-white/10 bg-white/10 text-white/90 hover:bg-white/15 active:bg-white/25'
            )}
          >
            {busy === 'pulling' ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <ClipboardCopy className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{t('Pull remote clipboard')}</span>
          </button>
        </div>
        {keyboard?.end}
      </div>
    </div>
  );
}
