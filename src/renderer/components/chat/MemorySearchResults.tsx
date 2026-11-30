import { useState } from 'react';
import { CATEGORY_THEME } from '@/components/memory/memoryPalette';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type {
  MemoryCaptureView,
  MemoryReadView,
  MemorySearchHit,
  MemoryWriteView,
  SessionSearchHitView,
} from './memorySearchHits';

export function MemorySearchResults({
  hits,
  defaultOpen = false,
}: {
  hits: MemorySearchHit[];
  defaultOpen?: boolean;
}) {
  const { t } = useI18n();
  if (hits.length === 0) {
    return <p className="px-3 py-2 text-xs text-muted-foreground">{t('No results')}</p>;
  }
  return (
    <ul className="divide-y divide-border/60">
      {hits.map((hit) => (
        <MemoryHitRow key={hit.id} hit={hit} defaultOpen={defaultOpen} />
      ))}
    </ul>
  );
}

/** memory_capture（v1）：写入的那条直接展开；未写入时说明原因并列出挡住它的相似记忆 */
export function MemoryCaptureResult({ view }: { view: MemoryCaptureView }) {
  const { t } = useI18n();
  const note = view.written
    ? view.deduplicated && t('Identical memory already exists, nothing new was written')
    : t('Similar memories already exist, nothing was written');
  return (
    <>
      {note && <p className="px-3 pt-2 text-xs text-muted-foreground">{note}</p>}
      {view.written ? (
        <MemorySearchResults hits={[view.memory]} defaultOpen />
      ) : (
        <MemorySearchResults hits={view.candidates} />
      )}
    </>
  );
}

/** memory_read（v2）：结构化展示专题 Markdown 笔记的元信息与正文 */
export function MemoryReadResult({ view }: { view: MemoryReadView }) {
  const { t } = useI18n();
  if (!view.found) {
    return (
      <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-muted-foreground">
        <span>{t('Memory not found')}</span>
        <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
          {view.path}
        </code>
      </div>
    );
  }
  const theme = CATEGORY_THEME[view.category];
  return (
    <div className="divide-y divide-border/60">
      <div className="flex flex-wrap items-center gap-1.5 bg-muted/20 px-3 py-2">
        <span className={cn('h-2 w-2 shrink-0 rounded-full', theme.dotClass)} />
        <span className="min-w-0 font-medium text-foreground text-xs">{view.title}</span>
        <code className="rounded bg-muted/75 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {view.path}
        </code>
        {view.space && (
          <Badge variant="outline" size="sm">
            {t(view.space === 'global' ? 'Global' : 'Project')}
          </Badge>
        )}
        {view.keywords.length > 0 && (
          <span className="ml-auto flex flex-wrap items-center gap-1">
            {view.keywords.slice(0, 5).map((kw) => (
              <span
                key={kw}
                className="rounded-full bg-teal-500/10 px-1.5 py-0.2 text-[10px] text-teal-700 dark:text-teal-300"
              >
                #{kw}
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="px-3 py-2.5 select-text">
        {view.abstract && view.abstract !== view.title && (
          <p className="mb-1.5 text-[11px] text-muted-foreground">{view.abstract}</p>
        )}
        <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
          {view.content}
        </div>
      </div>
    </div>
  );
}

/** memory_write（v2）：新建 / 原地覆写 / Tombstone 遗忘 / 拦截的结构化展示 */
export function MemoryWriteResult({ view }: { view: MemoryWriteView }) {
  const { t } = useI18n();
  if (view.status === 'blocked') {
    return <p className="px-3 py-2 text-xs text-destructive">{view.error}</p>;
  }
  if (view.status === 'deleted' || view.status === 'not_found') {
    const isDeleted = view.status === 'deleted';
    return (
      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-xs">
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[10px] font-medium',
            isDeleted
              ? 'bg-orange-500/12 text-orange-700 dark:text-orange-300'
              : 'bg-muted text-muted-foreground'
          )}
        >
          {isDeleted ? t('Forgotten (tombstone written)') : t('Memory not found')}
        </span>
        <code className="rounded bg-muted/75 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
          {view.path}
        </code>
        {view.space && (
          <Badge variant="outline" size="sm">
            {t(view.space === 'global' ? 'Global' : 'Project')}
          </Badge>
        )}
      </div>
    );
  }

  const theme = CATEGORY_THEME[view.category];
  const isCreated = view.status === 'created';
  return (
    <div className="divide-y divide-border/60">
      <div className="flex flex-wrap items-center gap-1.5 bg-muted/20 px-3 py-2">
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[10px] font-medium',
            isCreated
              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
              : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
          )}
        >
          {isCreated ? t('Created memory') : t('Updated memory')}
        </span>
        <span className={cn('h-2 w-2 shrink-0 rounded-full', theme.dotClass)} />
        <span className="min-w-0 font-medium text-foreground text-xs">{view.title}</span>
        <code className="rounded bg-muted/75 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {view.path}
        </code>
        {view.space && (
          <Badge variant="outline" size="sm">
            {t(view.space === 'global' ? 'Global' : 'Project')}
          </Badge>
        )}
      </div>
      {view.content && (
        <div className="whitespace-pre-wrap break-words px-3 py-2.5 text-xs leading-relaxed text-foreground/90 select-text">
          {view.content}
        </div>
      )}
    </div>
  );
}

/** session_search（v2）：L2 原始历史会话回溯片段列表 */
export function SessionSearchResults({ hits }: { hits: SessionSearchHitView[] }) {
  const { t } = useI18n();
  if (hits.length === 0) {
    return <p className="px-3 py-2 text-xs text-muted-foreground">{t('No results')}</p>;
  }
  return (
    <ul className="divide-y divide-border/60">
      {hits.map((hit, idx) => (
        <SessionHitRow key={`${hit.sessionId}:${hit.entryId ?? idx}`} hit={hit} />
      ))}
    </ul>
  );
}

function SessionHitRow({ hit }: { hit: SessionSearchHitView }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={(event) => {
          const selection = window.getSelection();
          if (selection?.toString() && event.currentTarget.contains(selection.anchorNode)) return;
          setOpen((v) => !v);
        }}
        className="block w-full cursor-pointer px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Badge variant={hit.role === 'user' ? 'secondary' : 'outline'} size="sm">
            {t(hit.role === 'user' ? 'User' : 'Assistant')}
          </Badge>
          <code className="truncate font-mono text-[10px] text-muted-foreground">
            {hit.sessionId.slice(0, 12)}
          </code>
          {hit.timestamp && (
            <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/75">
              {hit.timestamp.slice(0, 16).replace('T', ' ')}
            </span>
          )}
        </span>
        <span
          className={cn(
            'mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground',
            open ? 'block' : 'line-clamp-2'
          )}
        >
          {hit.snippet}
        </span>
      </button>
    </li>
  );
}

function MemoryHitRow({ hit, defaultOpen }: { hit: MemorySearchHit; defaultOpen: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const theme = hit.category ? CATEGORY_THEME[hit.category] : null;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={(event) => {
          // 在本条内拖选复制时不切换折叠
          const selection = window.getSelection();
          if (selection?.toString() && event.currentTarget.contains(selection.anchorNode)) return;
          setOpen((v) => !v);
        }}
        className="block w-full cursor-pointer px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {theme && <span className={cn('h-2 w-2 shrink-0 rounded-full', theme.dotClass)} />}
          <span
            className={cn(
              'min-w-0 flex-1 font-medium text-foreground text-xs',
              open ? 'break-words' : 'truncate'
            )}
          >
            {hit.title}
          </span>
          {hit.path && (
            <code className="hidden sm:inline shrink-0 rounded bg-muted/75 px-1.5 py-0.2 font-mono text-[10px] text-muted-foreground">
              {hit.path}
            </code>
          )}
          {hit.unitType && (
            <Badge variant="secondary" size="sm">
              {hit.unitType}
            </Badge>
          )}
          {hit.space && (
            <Badge variant="outline" size="sm">
              {t(hit.space === 'global' ? 'Global' : 'Project')}
            </Badge>
          )}
          {hit.relevance !== null && (
            <span
              className="shrink-0 font-mono text-[10px] text-muted-foreground/70 tabular-nums"
              title={t('Semantic similarity')}
            >
              {hit.relevance.toFixed(2)}
            </span>
          )}
        </span>
        <span
          className={cn(
            'mt-0.5 whitespace-pre-wrap break-words text-muted-foreground text-xs leading-relaxed',
            open ? 'block' : 'line-clamp-2'
          )}
        >
          {hit.content}
        </span>
        {open && hit.keywords && hit.keywords.length > 0 && (
          <span className="mt-1.5 flex flex-wrap gap-1">
            {hit.keywords.slice(0, 6).map((kw) => (
              <span
                key={kw}
                className="rounded-full bg-teal-500/10 px-1.5 py-0.2 text-[10px] text-teal-700 dark:text-teal-300"
              >
                #{kw}
              </span>
            ))}
          </span>
        )}
      </button>
    </li>
  );
}
