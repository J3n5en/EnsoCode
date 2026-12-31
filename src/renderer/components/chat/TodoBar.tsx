import type { TodoItem } from '@shared/types/agent';
import { Check, ChevronDown, ChevronRight, Circle, CircleDot, ListTodo, X } from 'lucide-react';
import { type CSSProperties, useMemo, useState } from 'react';
import { EnsoCard, EnsoDisclosure, EnsoStatusPill } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { latestUnfinishedTodos } from '@/lib/pinnedTodos';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';

/** ✓/●/○ 清单；时间线 todo 行与固定待办条共用 */
export function TodoList({ todos }: { todos: TodoItem[] }) {
  return (
    <ul data-ui-slot="task-list" className="space-y-0.5 text-xs select-text">
      {todos.map((todo) => (
        <li
          key={todo.content}
          data-ui-slot="task-item"
          data-status={todo.status}
          className="flex items-start gap-1.5"
        >
          {todo.status === 'completed' ? (
            <Check className="mt-0.5 h-3 w-3 shrink-0 text-brand" />
          ) : todo.status === 'in_progress' ? (
            <CircleDot className="mt-0.5 h-3 w-3 shrink-0 text-brand" />
          ) : (
            <Circle className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground/50" />
          )}
          <span
            className={cn(
              todo.status === 'completed'
                ? 'text-muted-foreground line-through'
                : todo.status === 'in_progress'
                  ? 'font-medium'
                  : 'text-muted-foreground'
            )}
          >
            {todo.content}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 清单进度条：强调色只用在完成比例上 */
export function TodoProgress({
  done,
  total,
  className,
}: {
  done: number;
  total: number;
  className?: string;
}) {
  return (
    <div
      data-ui-slot="task-progress-bar"
      className={cn('h-0.5 overflow-hidden rounded-full bg-border', className)}
    >
      <div
        data-ui-slot="task-progress-fill"
        className="h-full rounded-full bg-brand transition-[width]"
        style={{ width: `${total ? (done / total) * 100 : 0}%` }}
      />
    </div>
  );
}

/**
 * 可选圆形进度环（默认隐藏，由 Ensō Sumi Ink 等风格经 CSS 显式开启）。
 * 通过 `--task-progress` (0..1) 与 pathLength=100 驱动弧线进度。
 */
export function TodoProgressRing({
  done,
  total,
  className,
}: {
  done: number;
  total: number;
  className?: string;
}) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  return (
    <div
      aria-hidden="true"
      data-ui-slot="task-progress-ring"
      data-done={done}
      data-total={total}
      style={{ '--task-progress': ratio } as CSSProperties}
      className={cn('relative size-14 shrink-0 items-center justify-center select-none', className)}
    >
      <svg viewBox="0 0 64 64" className="size-full -rotate-90 overflow-visible" aria-hidden="true">
        <circle
          cx="32"
          cy="32"
          r="25"
          fill="none"
          pathLength={100}
          strokeWidth="4.5"
          data-ui-slot="task-progress-ring-track"
          className="stroke-border/60"
        />
        <circle
          cx="32"
          cy="32"
          r="25"
          fill="none"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset={100 - ratio * 100}
          strokeLinecap="round"
          strokeWidth="5"
          data-ui-slot="task-progress-ring-arc"
          className="stroke-foreground transition-[stroke-dashoffset] duration-300"
        />
      </svg>
      <span
        data-ui-slot="task-progress-ring-label"
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs font-medium tabular-nums"
      >
        {done}/{total}
      </span>
    </div>
  );
}

/** 会话内已手动隐藏的清单（按 todo toolCallId）；模型更新清单后换新 id 自动重新出现 */
const MAX_HIDDEN_TODO_LISTS = 200;
const hiddenTodoLists = new Set<string>();

function hideTodoList(id: string): void {
  if (hiddenTodoLists.has(id)) hiddenTodoLists.delete(id);
  hiddenTodoLists.add(id);
  while (hiddenTodoLists.size > MAX_HIDDEN_TODO_LISTS) {
    const oldest = hiddenTodoLists.values().next().value;
    if (oldest === undefined) break;
    hiddenTodoLists.delete(oldest);
  }
}

/** 输入框上方的固定待办条：最新清单仍有未完成项时显示，默认一行摘要，可展开 */
export function TodoBar({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const enabled = useSettingsStore((s) => s.pinUnfinishedTodos);
  const messages = useSessionsStore((s) => s.conversations[conversationId]?.messages);
  const toolTodos = useSessionsStore((s) => s.conversations[conversationId]?.toolTodos);
  const list = useMemo(
    () => (enabled && messages ? latestUnfinishedTodos(messages, toolTodos) : null),
    [enabled, messages, toolTodos]
  );
  const [expanded, setExpanded] = useState(false);
  const [, setHiddenVersion] = useState(0);
  if (!list || hiddenTodoLists.has(list.id)) return null;
  const done = list.todos.filter((todo) => todo.status === 'completed').length;
  const current =
    list.todos.find((todo) => todo.status === 'in_progress') ??
    list.todos.find((todo) => todo.status === 'pending');
  const hasInProgress = list.todos.some((todo) => todo.status === 'in_progress');
  return (
    <EnsoCard
      variant="rail"
      accent={hasInProgress ? 'running' : 'neutral'}
      data-enso="todo"
      data-ui-slot="task-bar"
      data-expanded={expanded ? 'true' : 'false'}
      className="mb-1.5 py-1.5 pr-3 pl-4 text-xs shadow-xs select-text"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ListTodo className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium">{t('Todos')}</span>
          <EnsoStatusPill
            tone={hasInProgress ? 'running' : 'neutral'}
            dot={hasInProgress}
            label={`${done}/${list.todos.length}`}
            className="px-1.5 py-px text-[10.5px]"
          />
          {!expanded && current && (
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={current.content}>
              {current.content}
            </span>
          )}
          {expanded ? (
            <ChevronDown className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
        </button>
        <button
          type="button"
          title={t('Hide until the todo list updates')}
          onClick={() => {
            hideTodoList(list.id);
            setHiddenVersion((value) => value + 1);
          }}
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <EnsoDisclosure open={expanded}>
        <div className="mt-1.5 max-h-48 overflow-y-auto pb-0.5">
          <TodoProgress done={done} total={list.todos.length} className="mb-2" />
          <TodoList todos={list.todos} />
        </div>
      </EnsoDisclosure>
    </EnsoCard>
  );
}
