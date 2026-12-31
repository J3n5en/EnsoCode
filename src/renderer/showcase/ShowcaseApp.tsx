import {
  Columns2,
  Frame,
  Globe,
  Layers,
  Monitor,
  Moon,
  Search,
  Smartphone,
  Sun,
} from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode, useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { ALL_STORIES, findStoryById } from './stories';
import {
  CATEGORY_META,
  type RedesignStatus,
  STATUS_META,
  type StoryCategory,
  type StoryEntry,
} from './types';

type ViewportPreset = 'chat' | 'wide' | 'full' | 'mobile';

const VIEWPORT_WIDTHS: Record<ViewportPreset, { label: string; maxWidthClass: string }> = {
  chat: { label: 'Chat 680px', maxWidthClass: 'max-w-[680px]' },
  wide: { label: 'Wide 920px', maxWidthClass: 'max-w-[920px]' },
  full: { label: 'Full 100%', maxWidthClass: 'max-w-full' },
  mobile: { label: 'Mobile 390px', maxWidthClass: 'max-w-[390px]' },
};

function readStoryIdFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.hash.match(/^#story=([a-z0-9-]+)$/i);
  return match ? match[1] : null;
}

class StoryErrorBoundary extends Component<
  { storyId: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidUpdate(prevProps: { storyId: string }): void {
    if (prevProps.storyId !== this.props.storyId && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 错误已在卡片内可视化展示
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div
          data-showcase-error={this.props.storyId}
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          <p className="font-medium">Story 渲染异常：{this.props.storyId}</p>
          <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px]">
            {this.state.error.message}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

export function ShowcaseApp() {
  const [selectedId, setSelectedId] = useState<string>(() => {
    const fromHash = readStoryIdFromHash();
    return findStoryById(fromHash)?.id ?? ALL_STORIES[0]?.id ?? '';
  });
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | RedesignStatus>('all');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [locale, setLocale] = useState<'zh' | 'en'>('zh');
  const [viewport, setViewport] = useState<ViewportPreset>('chat');
  const [framed, setFramed] = useState(true);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    useSettingsStore.setState((state) => ({ ...state, theme }));
  }, [theme]);

  useEffect(() => {
    useSettingsStore.setState((state) => ({ ...state, locale }));
  }, [locale]);

  useEffect(() => {
    const onHashChange = () => {
      const fromHash = readStoryIdFromHash();
      if (fromHash && findStoryById(fromHash)) {
        setSelectedId(fromHash);
        setShowAll(false);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const selectStory = (id: string) => {
    setSelectedId(id);
    setShowAll(false);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', `#story=${id}`);
    }
  };

  const filteredStories = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return ALL_STORIES.filter((story) => {
      if (statusFilter !== 'all' && story.status !== statusFilter) return false;
      if (!needle) return true;
      return (
        story.id.toLowerCase().includes(needle) ||
        story.title.toLowerCase().includes(needle) ||
        story.sourcePath.toLowerCase().includes(needle) ||
        story.description.toLowerCase().includes(needle) ||
        (story.toolNames?.some((name) => name.toLowerCase().includes(needle)) ?? false)
      );
    });
  }, [query, statusFilter]);

  const groupedStories = useMemo(() => {
    const categories = (Object.keys(CATEGORY_META) as StoryCategory[]).sort(
      (a, b) => CATEGORY_META[a].order - CATEGORY_META[b].order
    );
    return categories
      .map((category) => ({
        category,
        meta: CATEGORY_META[category],
        stories: filteredStories.filter((story) => story.category === category),
      }))
      .filter((group) => group.stories.length > 0);
  }, [filteredStories]);

  const doneCount = useMemo(
    () => ALL_STORIES.filter((story) => story.status === 'done').length,
    []
  );

  const activeStory: StoryEntry | undefined =
    findStoryById(selectedId) ?? filteredStories[0] ?? ALL_STORIES[0];

  const visibleStories = showAll ? filteredStories : activeStory ? [activeStory] : [];

  return (
    <div
      data-showcase-root="true"
      data-theme={theme}
      className="flex h-screen w-screen overflow-hidden bg-background text-foreground"
    >
      {/* Sidebar */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-border bg-card/50">
        <div className="border-b border-border px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-primary" />
              <h1 className="text-sm font-semibold tracking-tight">Tool Cards Showcase</h1>
            </div>
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {doneCount}/{ALL_STORIES.length}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            对应追踪文档：docs/tool-cards-redesign.md
          </p>

          <div className="relative mt-2.5">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
            <input
              type="search"
              aria-label="搜索组件或工具名"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索工具名 / ID / 文件…"
              className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="mt-2 flex flex-wrap gap-1">
            {(
              [
                ['all', '全部'],
                ['todo', STATUS_META.todo.label],
                ['in_progress', STATUS_META.in_progress.label],
                ['done', STATUS_META.done.label],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={cn(
                  'rounded-md px-2 py-0.5 text-[11px] transition-colors',
                  statusFilter === key
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-2.5" aria-label="组件导航">
          {groupedStories.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              没有匹配的工具卡片
            </p>
          ) : (
            <div className="space-y-4">
              {groupedStories.map((group) => (
                <div key={group.category}>
                  <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground">
                    <span>{group.meta.label}</span>
                    <span className="font-mono text-[10px]">{group.stories.length}</span>
                  </div>
                  <ul className="space-y-0.5">
                    {group.stories.map((story) => {
                      const selected = !showAll && activeStory?.id === story.id;
                      const statusMeta = STATUS_META[story.status];
                      return (
                        <li key={story.id}>
                          <button
                            type="button"
                            data-showcase-nav={story.id}
                            onClick={() => selectStory(story.id)}
                            className={cn(
                              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                              selected
                                ? 'bg-accent text-accent-foreground font-medium'
                                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                            )}
                          >
                            <span
                              className={cn(
                                'h-1.5 w-1.5 shrink-0 rounded-full',
                                statusMeta.dotClass
                              )}
                              title={statusMeta.label}
                            />
                            <span className="min-w-0 flex-1 truncate">{story.title}</span>
                            <span className="shrink-0 font-mono text-[10px] opacity-60">
                              {story.variants.length}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </nav>
      </aside>

      {/* Main Stage */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium">
              {showAll ? `全部展示（${filteredStories.length} 组）` : (activeStory?.title ?? '')}
            </span>
            {!showAll && activeStory && (
              <span
                className={cn(
                  'shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium',
                  STATUS_META[activeStory.status].badgeClass
                )}
              >
                {STATUS_META[activeStory.status].label}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowAll((value) => !value)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-colors',
                showAll
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-background text-muted-foreground hover:text-foreground'
              )}
              title="切换单卡片模式 / 全览模式"
            >
              <Columns2 className="h-3.5 w-3.5" />
              <span>{showAll ? '全览' : '单卡'}</span>
            </button>

            <button
              type="button"
              onClick={() => setFramed((value) => !value)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-colors',
                framed
                  ? 'bg-accent text-accent-foreground'
                  : 'bg-background text-muted-foreground hover:text-foreground'
              )}
              title="切换结构化工具卡片的 framed 秘书边框"
            >
              <Frame className="h-3.5 w-3.5" />
              <span>{framed ? '秘书边框: 开' : '秘书边框: 关'}</span>
            </button>

            <div className="flex items-center rounded-md border border-border bg-background p-0.5">
              {(
                [
                  ['chat', Monitor, 'Chat'],
                  ['wide', Monitor, 'Wide'],
                  ['full', Monitor, 'Full'],
                  ['mobile', Smartphone, 'Mobile'],
                ] as const
              ).map(([preset, Icon, label]) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setViewport(preset)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] transition-colors',
                    viewport === preset
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <Icon className="h-3 w-3" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <button
              type="button"
              aria-label="切换语言"
              onClick={() => setLocale((value) => (value === 'zh' ? 'en' : 'zh'))}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '中文' : 'EN'}</span>
            </button>

            <button
              type="button"
              aria-label="切换深浅色主题"
              onClick={() => setTheme((value) => (value === 'light' ? 'dark' : 'light'))}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              {theme === 'light' ? (
                <Moon className="h-3.5 w-3.5" />
              ) : (
                <Sun className="h-3.5 w-3.5" />
              )}
              <span>{theme === 'light' ? '浅色' : '深色'}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto max-w-5xl space-y-8">
            {visibleStories.map((story) => (
              <section key={story.id} data-showcase-story={story.id} className="space-y-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/70 pb-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-base font-semibold">{story.title}</h2>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        #{story.id}
                      </code>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">{story.description}</p>
                  </div>
                  <code className="font-mono text-[11px] text-muted-foreground">
                    {story.sourcePath}
                  </code>
                </div>

                <div className="space-y-4">
                  {story.variants.map((variant) => (
                    <div
                      key={variant.id}
                      data-showcase-variant={variant.id}
                      className="rounded-xl border border-border/80 bg-card/30 p-4"
                    >
                      <div className="mb-3 flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">{variant.label}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {story.wideCanvas && viewport === 'chat'
                            ? VIEWPORT_WIDTHS.full.label
                            : VIEWPORT_WIDTHS[viewport].label}
                        </span>
                      </div>
                      {variant.description && (
                        <p className="mb-3 text-[11px] text-muted-foreground">
                          {variant.description}
                        </p>
                      )}
                      <div
                        className={cn(
                          'mx-auto w-full rounded-lg border border-dashed border-border/70 bg-background p-4',
                          story.wideCanvas && viewport === 'chat'
                            ? VIEWPORT_WIDTHS.full.maxWidthClass
                            : VIEWPORT_WIDTHS[viewport].maxWidthClass
                        )}
                      >
                        <StoryErrorBoundary storyId={`${story.id}/${variant.id}`}>
                          {variant.render({ framed, locale })}
                        </StoryErrorBoundary>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </main>
      </div>
    </div>
  );
}
