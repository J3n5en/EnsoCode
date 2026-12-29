import { ChevronsUp } from 'lucide-react';
import { useCallback } from 'react';
import { useI18n } from '@/i18n';
import { MESSAGE_COLLAPSE_PREFIX, useTurnCollapseStore } from '@/stores/turnCollapse';
import { useSessionCollapse, useSessionCollapseCount } from './sessionCollapse';
import { useThinkingCollapse } from './thinkingCollapse';

/** 会话级浮动「全部收起」：只在有展开项时出现，样式/位置沿用 #991 的浮动按钮 */
export function SessionCollapseButton({ conversationId }: { conversationId?: string }) {
  const { t } = useI18n();
  const collapseStore = useSessionCollapse();
  const count = useSessionCollapseCount();
  const { collapseAll: collapseThinking } = useThinkingCollapse();
  const hasStoredExpandedMessage = useTurnCollapseStore((state) =>
    conversationId === undefined
      ? false
      : Object.entries(state.toolRowsByConversation[conversationId] ?? {}).some(
          ([key, collapsed]) => key.startsWith(MESSAGE_COLLAPSE_PREFIX) && collapsed === false
        )
  );
  const collapseAll = useCallback(() => {
    collapseStore?.collapseAll();
    collapseThinking();
    if (conversationId !== undefined) {
      useTurnCollapseStore.getState().clearMessageCollapses(conversationId);
    }
  }, [collapseStore, collapseThinking, conversationId]);
  if (count === 0 && !hasStoredExpandedMessage) return null;
  const label = t('Collapse everything');
  return (
    <button
      type="button"
      data-enso="collapse-all"
      data-quote-skip=""
      aria-label={label}
      title={label}
      onClick={collapseAll}
      className="absolute top-3 right-3 z-10 inline-flex h-7 items-center gap-1 rounded-full border bg-card px-2.5 text-xs text-muted-foreground shadow-float transition-colors hover:text-foreground"
    >
      <ChevronsUp className="h-3 w-3" />
      <span>{label}</span>
    </button>
  );
}
