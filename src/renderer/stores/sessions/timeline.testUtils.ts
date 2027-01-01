import type { ProjectedMessage } from '@shared/types/agent';
import type { TurnCollapseOverride } from '@/stores/turnCollapse';
import type { TimelineItem } from './timeline';

/** 构造带来源的轮次覆盖 Map；默认按用户手动操作记 */
export function turnOverrides(
  entries: Iterable<readonly [string, boolean]> = [],
  source: TurnCollapseOverride['source'] = 'manual'
): Map<string, TurnCollapseOverride> {
  return new Map(
    [...entries].map(([turnId, collapsed]) => [turnId, { collapsed, source, updatedAt: 0 }])
  );
}

export const user = (text: string): ProjectedMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});

export type UserItem = Extract<TimelineItem, { kind: 'user' }>;
export type ToolTimelineItem = Extract<TimelineItem, { kind: 'tool' }>;

export const toolItem = (
  key: string,
  name = 'bash',
  edits: TimelineItem[] = []
): ToolTimelineItem =>
  ({
    kind: 'tool',
    key,
    name,
    summary: name,
    output: null,
    state: 'ok',
    edits: edits.length > 0 ? [{ oldText: 'a', newText: 'b' }] : null,
  }) as ToolTimelineItem;

export const userItem = (key: string): UserItem => ({
  kind: 'user',
  key,
  text: 'q',
  images: [],
});
export const textItem = (key: string): Extract<TimelineItem, { kind: 'text' }> => ({
  kind: 'text',
  key,
  text: 'a',
  streaming: false,
});
export const thinkingItem = (key: string): Extract<TimelineItem, { kind: 'thinking' }> => ({
  kind: 'thinking',
  key,
  text: 't',
  streaming: false,
  durationMs: null,
});

/** 回答完成后立刻折。进行中的尾段不走这条。 */
export const activityOn = (_rows?: TimelineItem[], _running = false) => ({
  collapseCompletedActivity: true as const,
});

export const users = (items: TimelineItem[]): UserItem[] =>
  items.filter((item): item is UserItem => item.kind === 'user');
export const userByText = (items: TimelineItem[], text: string): UserItem => {
  const found = users(items).find((item) => item.text === text);
  if (!found) throw new Error(`user item not found: ${text}`);
  return found;
};
