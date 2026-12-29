import { ChevronsUp } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { useI18n } from '@/i18n';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { MESSAGE_COLLAPSE_PREFIX, useTurnCollapseStore } from '@/stores/turnCollapse';
import { useSessionCollapse, useSessionCollapseCount } from './sessionCollapse';
import { useHasExpandedThinking, useThinkingCollapse } from './thinkingCollapse';

/** 会话级浮动「全部收起」：只在有展开项时出现，样式/位置沿用 #991 的浮动按钮 */
export function SessionCollapseButton({
  conversationId,
  folded = [],
  hasExpandedGroup = false,
  onCollapseGroups,
}: {
  conversationId?: string;
  folded?: readonly TimelineItem[];
  hasExpandedGroup?: boolean;
  onCollapseGroups?: () => void;
}) {
  const { t } = useI18n();
  const collapseStore = useSessionCollapse();
  const count = useSessionCollapseCount();
  const { collapseAll: collapseThinking } = useThinkingCollapse();
  const { thinkingKeys, messageKeys } = useMemo(() => {
    const thinking: string[] = [];
    const messages = new Set<string>();
    for (const row of folded) {
      if (row.kind === 'thinking') thinking.push(row.key);
      else if (row.kind === 'user')
        messages.add(`${MESSAGE_COLLAPSE_PREFIX}${row.turnId ?? row.key}`);
    }
    return { thinkingKeys: thinking, messageKeys: messages };
  }, [folded]);
  const hasExpandedThinking = useHasExpandedThinking(thinkingKeys);
  const hasStoredExpandedMessage = useTurnCollapseStore((state) => {
    if (conversationId === undefined || messageKeys.size === 0) return false;
    const rows = state.toolRowsByConversation[conversationId];
    if (!rows) return false;
    for (const key of messageKeys) if (rows[key] === false) return true;
    return false;
  });
  const collapseAll = useCallback(() => {
    collapseStore?.collapseAll();
    onCollapseGroups?.();
    collapseThinking();
    if (conversationId !== undefined) {
      useTurnCollapseStore.getState().clearMessageCollapses(conversationId);
    }
  }, [collapseStore, onCollapseGroups, collapseThinking, conversationId]);
  if (count === 0 && !hasExpandedGroup && !hasExpandedThinking && !hasStoredExpandedMessage)
    return null;
  const label = t('Collapse everything');
  return (
    <button
      type="button"
      data-enso="collapse-all"
      data-quote-skip=""
      aria-label={label}
      title={label}
      onClick={collapseAll}
      className="absolute top-3 right-3 z-10 inline-flex h-7 w-7 items-center justify-center gap-1 rounded-full border bg-card text-xs text-muted-foreground shadow-float transition-colors hover:text-foreground @min-[36rem]:w-auto @min-[36rem]:px-2.5"
    >
      <ChevronsUp className="h-3 w-3 shrink-0" />
      <span className="hidden @min-[36rem]:inline">{label}</span>
    </button>
  );
}
