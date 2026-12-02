import { useState } from 'react';
import { useI18n } from '@/i18n';

/** 只认浏览器生成的真实点击；脚本 dispatch 或 element.click() 产生的事件 isTrusted 为 false */
export function isTrustedActivation(event: { isTrusted: boolean }): boolean {
  return event.isTrusted === true;
}

/**
 * 宿主自己画在插件 iframe 外面的确认条。插件页面碰不到这块 DOM，
 * 用户点「发送」才把页面给的内容以 owner 身份交给秘书
 */
export function OwnerSubmitBar({
  summary,
  payloadJson,
  busy,
  error,
  onSend,
  onCancel,
}: {
  summary: string;
  payloadJson: string;
  busy: boolean;
  error: string | null;
  onSend(): void;
  onCancel(): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div
      role="alertdialog"
      aria-label={t('Submit to secretary')}
      // 全局页面挂在 pointer-events-none 的常驻层里，只有 iframe 单独放开；确认条自己也要能点
      className="pointer-events-auto shrink-0 border-b border-border bg-muted px-3 py-2 text-xs text-foreground"
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={summary}>
          {t('Submit to secretary: {{summary}}', { summary })}
        </span>
        <button
          type="button"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {t('View data')}
        </button>
        <button
          type="button"
          disabled={busy || error !== null}
          className="shrink-0 rounded bg-primary px-2 py-0.5 text-primary-foreground disabled:opacity-50"
          onClick={(event) => {
            if (isTrustedActivation(event.nativeEvent)) onSend();
          }}
        >
          {t('Send')}
        </button>
        <button
          type="button"
          disabled={busy}
          className="shrink-0 rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-50"
          onClick={onCancel}
        >
          {t('Cancel')}
        </button>
      </div>
      {open && (
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-1.5 font-mono text-[11px] text-muted-foreground">
          {payloadJson}
        </pre>
      )}
      {error && <div className="mt-1 text-destructive">{error}</div>}
    </div>
  );
}
