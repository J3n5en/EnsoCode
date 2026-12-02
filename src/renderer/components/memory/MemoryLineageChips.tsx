import type { MemoryV2DerivedSessionMeta } from '@shared/memory/v2';
import { ArrowUpRight } from 'lucide-react';
import * as React from 'react';
import { cn } from '@/lib/utils';
import { closeSettings } from '@/stores/appView';
import { useSessionsStore } from '@/stores/sessions';
import { formatShortTime } from './memoryPalette';

/**
 * 渲染记忆文档的「血缘来源」会话标签：
 * 1. 优先从会话 store 解析真实对话标题，点击直接关设置页并跳回原会话；
 * 2. 若原会话已删或属于后台/机器人会话，则回退展示 session_cursors 的提炼摘要；
 * 3. 若均无记录，才回退为「历史会话 #短ID」，悬停完整展示摘要、时间与完整 ID。
 */
export function MemoryLineageChips({
  sessionIds,
  derivedSessions,
  maxItems = 3,
  variant = 'inline',
}: {
  sessionIds: readonly string[];
  derivedSessions?: readonly MemoryV2DerivedSessionMeta[];
  maxItems?: number;
  variant?: 'inline' | 'inspector';
}) {
  const conversations = useSessionsStore((state) => state.conversations);
  const selectConversation = useSessionsStore((state) => state.selectConversation);

  const metaById = React.useMemo(
    () => new Map((derivedSessions ?? []).map((m) => [m.sessionId, m])),
    [derivedSessions]
  );

  const visible = sessionIds.slice(0, maxItems);
  const overflow = Math.max(0, sessionIds.length - visible.length);

  return (
    <>
      {visible.map((sid) => {
        const conv = conversations[sid];
        const meta = metaById.get(sid);
        const title = conv?.title?.trim();
        const summary = meta?.rolloutSummary?.trim();
        const displayLabel = title || summary || `历史会话 #${sid.slice(0, 8)}`;

        const tooltipParts: string[] = [];
        if (title) {
          tooltipParts.push(`会话：${title}${conv?.archived ? '（已归档）' : ''}`);
        }
        if (summary && summary !== title) {
          tooltipParts.push(`提炼摘要：${summary}`);
        }
        const convTime = conv?.lastActiveAt ?? conv?.createdAt;
        const timeStr = meta?.updatedAt
          ? formatShortTime(meta.updatedAt)
          : convTime
            ? formatShortTime(new Date(convTime).toISOString())
            : null;
        if (timeStr && timeStr !== '—') {
          tooltipParts.push(`时间：${timeStr}`);
        }
        tooltipParts.push(`会话 ID：${sid}`);
        if (conv) {
          tooltipParts.push('点击跳转到原会话');
        }
        const tooltip = tooltipParts.join('\n');

        const baseClass =
          variant === 'inspector'
            ? 'inline-flex max-w-[200px] items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 text-[10.5px] text-foreground/85'
            : 'inline-flex max-w-[180px] items-center gap-1 rounded bg-blue-500/10 px-1.5 py-0.5 text-[10.5px] text-blue-700 dark:text-blue-300';

        if (conv) {
          return (
            <button
              key={sid}
              type="button"
              title={tooltip}
              onClick={() => {
                selectConversation(sid);
                closeSettings();
              }}
              className={cn(
                baseClass,
                'cursor-pointer transition-colors',
                variant === 'inspector'
                  ? 'hover:bg-muted hover:text-foreground'
                  : 'hover:bg-blue-500/20'
              )}
            >
              <span className="truncate">{displayLabel}</span>
              <ArrowUpRight className="h-2.5 w-2.5 shrink-0 opacity-75" />
            </button>
          );
        }

        return (
          <span key={sid} title={tooltip} className={cn(baseClass, 'opacity-85')}>
            <span className="truncate">{displayLabel}</span>
          </span>
        );
      })}
      {overflow > 0 && <span className="text-[10px] text-muted-foreground">+{overflow}</span>}
    </>
  );
}
