import { parseFollowupSuggestions } from '@shared/followupSuggestions';
import { Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

export interface FollowupCapsulesProps {
  /** 当前会话 id；切换会话时自动隐藏当前胶囊 */
  conversationId: string;
  /** 旁路生成的候选后续建议 */
  suggestions: readonly string[];
  /** 当前输入框草稿文本；非空（用户开始输入）时自动隐藏 */
  draftText?: string;
  /** 会话运行中时不展示胶囊 */
  running?: boolean;
  /** 点击胶囊仅填入输入框，不直接发送 */
  onFillInput: (suggestion: string) => void;
  /** 因点击、开始输入或切会话自动隐藏时回调 */
  onDismiss?: () => void;
  className?: string;
}

/**
 * 旁路无侵入 Follow-up 建议胶囊栏：
 * - 点击胶囊仅将文本填入输入框，由用户决定是否修改或发送
 * - 用户开始输入或切换会话时自动隐藏
 */
export function FollowupCapsules({
  conversationId,
  suggestions,
  draftText = '',
  running = false,
  onFillInput,
  onDismiss,
  className,
}: FollowupCapsulesProps) {
  const { t } = useI18n();
  const normalized = useMemo(() => parseFollowupSuggestions(suggestions), [suggestions]);
  const signature = normalized.join('\u0000');
  const hasDraft = draftText.trim().length > 0;

  const [state, setState] = useState(() => ({
    conversationId,
    signature,
    dismissed: false,
  }));

  if (state.conversationId !== conversationId) {
    setState({ conversationId, signature, dismissed: true });
  } else if (hasDraft && !state.dismissed) {
    setState({ conversationId, signature, dismissed: true });
  } else if (state.signature !== signature) {
    setState({
      conversationId,
      signature,
      dismissed: hasDraft || !signature,
    });
  }

  const dismissed = state.dismissed || state.conversationId !== conversationId || hasDraft;

  const prevDismissedRef = useRef(dismissed);
  useEffect(() => {
    const wasDismissed = prevDismissedRef.current;
    prevDismissedRef.current = dismissed;
    if (!wasDismissed && dismissed) {
      onDismiss?.();
    }
  }, [dismissed, onDismiss]);

  if (running || dismissed || normalized.length === 0) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label={t('Suggested follow-ups')}
      data-slot="followup-capsules"
      className={cn('flex flex-wrap items-center gap-1.5', className)}
    >
      {normalized.map((item) => (
        <button
          key={item}
          type="button"
          data-slot="followup-capsule"
          title={item}
          onClick={() => {
            onFillInput(item);
            setState({ conversationId, signature, dismissed: true });
          }}
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-card/80 px-3 py-1 text-xs text-foreground/85 shadow-2xs transition-[border-color,background-color,color] duration-150 hover:border-brand/35 hover:bg-brand/6 hover:text-foreground"
        >
          <Sparkles className="size-3 shrink-0 text-brand/80" aria-hidden="true" />
          <span className="truncate">{item}</span>
        </button>
      ))}
    </div>
  );
}
