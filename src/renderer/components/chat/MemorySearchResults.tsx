import { useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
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

const MEMORY_MD_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-1 mb-1.5 text-[13px] font-semibold text-foreground first:mt-0">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-2.5 mb-1 text-xs font-semibold text-foreground first:mt-0">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-2 mb-0.5 text-xs font-medium text-foreground first:mt-0">{children}</h3>
  ),
  p: ({ children }) => <p className="my-1 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-1 list-disc space-y-0.5 pl-4">{children}</ul>,
  ol: ({ children }) => <ol className="my-1 list-decimal space-y-0.5 pl-4">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-1.5 border-l-2 border-border pl-2.5 text-muted-foreground">
      {children}
    </blockquote>
  ),
  code: ({ className, children }) => {
    const isBlock = Boolean(className?.includes('language-'));
    if (isBlock) {
      return <code className="font-mono text-[11px]">{children}</code>;
    }
    return (
      <code className="rounded bg-muted/80 px-1 py-0.2 font-mono text-[11px] text-foreground">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-1.5 overflow-x-auto rounded-md border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="w-full border-collapse text-[11px]">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-border/60 bg-muted/40 px-2 py-1 text-left font-medium text-foreground">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border border-border/60 px-2 py-1">{children}</td>,
  hr: () => <hr className="my-2 border-border/60" />,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-teal-700 underline underline-offset-2 hover:opacity-80 dark:text-teal-300"
    >
      {children}
    </a>
  ),
};

const MEMORY_REMARK_PLUGINS = [remarkGfm];

/** 记忆卡片内紧凑 Markdown 渲染：适配工具卡片尺寸，无副作用，保持标题/列表/代码块清晰 */
function MemoryMarkdownBody({ content, className }: { content: string; className?: string }) {
  return (
    <div
      className={cn(
        'break-words text-xs leading-relaxed text-foreground/90 select-text',
        className
      )}
    >
      <ReactMarkdown remarkPlugins={MEMORY_REMARK_PLUGINS} components={MEMORY_MD_COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
}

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
        {view.truncated && (
          <Badge
            variant="secondary"
            size="sm"
            title={view.totalChars ? t('{{count}} chars', { count: view.totalChars }) : undefined}
          >
            {t('Truncated')}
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
          <p className="mb-2 text-[11px] text-muted-foreground">{view.abstract}</p>
        )}
        <MemoryMarkdownBody content={view.content} />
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
        <div className="px-3 py-2.5">
          <MemoryMarkdownBody content={view.content} />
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
        {!open && (
          <span className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground text-xs leading-relaxed">
            {hit.content}
          </span>
        )}
      </button>
      {open && (
        <div className="px-3 pb-2.5 pt-0.5 select-text">
          <MemoryMarkdownBody content={hit.content} className="text-muted-foreground" />
          {hit.keywords && hit.keywords.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {hit.keywords.slice(0, 6).map((kw) => (
                <span
                  key={kw}
                  className="rounded-full bg-teal-500/10 px-1.5 py-0.2 text-[10px] text-teal-700 dark:text-teal-300"
                >
                  #{kw}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
