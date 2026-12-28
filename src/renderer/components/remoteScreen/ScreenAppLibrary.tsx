import { scoreAppSearch } from '@shared/computer/pinyinSearch';
import type {
  RemoteScreenDisplay,
  RemoteScreenSource,
  RemoteScreenWindow,
} from '@shared/computer/remoteScreen';
import {
  AppWindow,
  LayoutGrid,
  Loader2,
  Maximize2,
  Monitor,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import { screenSourceLabel } from './screenSourceLabel';

const CLOSE_CONFIRM_TIMEOUT_MS = 3000;

export interface ScreenAppLibraryAppItem {
  name: string;
  path?: string;
  running?: boolean;
}

export interface ScreenAppLibraryProps {
  displays: readonly RemoteScreenDisplay[];
  windows: readonly RemoteScreenWindow[];
  apps?: readonly ScreenAppLibraryAppItem[];
  activeSourceId: string | null;
  fittedWindowId?: string | null;
  windowFitBusy?: 'fitting' | 'restoring' | null;
  fittingWindowId?: string | null;
  isPortrait?: boolean;
  onSelectSource: (source: RemoteScreenSource) => void;
  onFitWindow?: (win: RemoteScreenWindow) => void;
  onRestoreWindows?: () => void;
  onCloseWindow?: (win: RemoteScreenWindow) => void;
  /** 有专属虚拟屏时才传 */
  onMoveWindowToVirtual?: (win: RemoteScreenWindow) => void;
  virtualDisplaySourceId?: string | null;
  virtualDisplaySupported?: boolean;
  virtualDisplaySetup?: 'install-driver';
  virtualDisplayBusy?: boolean;
  onToggleVirtualDisplay?: () => void;
  onLaunchApp?: (appName: string) => void;
  onRefresh: () => void;
  onClose: () => void;
  className?: string;
}

type LibraryTab = 'running' | 'all';

interface RunningAppGroup {
  readonly app: string;
  readonly windows: readonly RemoteScreenWindow[];
  readonly focused: boolean;
  readonly pinned: boolean;
  readonly mruIndex: number;
  readonly matchScore: number;
}

interface RankedAppItem {
  readonly item: ScreenAppLibraryAppItem;
  readonly pinned: boolean;
  readonly running: boolean;
  readonly matchScore: number;
  readonly index: number;
}

function readPinnedApps(): string[] {
  try {
    const raw = readScreenPref('pinned-apps');
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
    return result;
  } catch {
    return [];
  }
}

function writePinnedApps(apps: readonly string[]): void {
  writeScreenPref('pinned-apps', JSON.stringify(apps));
}

export function ScreenAppLibrary({
  displays,
  windows,
  apps = [],
  activeSourceId,
  fittedWindowId = null,
  windowFitBusy = null,
  fittingWindowId = null,
  isPortrait = false,
  onSelectSource,
  onFitWindow,
  onRestoreWindows,
  onCloseWindow,
  onMoveWindowToVirtual,
  virtualDisplaySourceId = null,
  virtualDisplaySupported = false,
  virtualDisplaySetup,
  virtualDisplayBusy = false,
  onToggleVirtualDisplay,
  onLaunchApp,
  onRefresh,
  onClose,
  className,
}: ScreenAppLibraryProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<LibraryTab>('running');
  const [pinnedApps, setPinnedApps] = useState<readonly string[]>(readPinnedApps);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);

  const pinnedSet = useMemo(() => new Set(pinnedApps), [pinnedApps]);
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const untitledLabel = t('Untitled');

  useEffect(() => {
    if (confirmCloseId === null) return;
    const timer = globalThis.setTimeout(() => {
      setConfirmCloseId(null);
    }, CLOSE_CONFIRM_TIMEOUT_MS);
    return () => globalThis.clearTimeout(timer);
  }, [confirmCloseId]);

  const togglePin = useCallback((appName: string) => {
    setPinnedApps((prev) => {
      const next = prev.includes(appName)
        ? prev.filter((name) => name !== appName)
        : [...prev, appName];
      writePinnedApps(next);
      return next;
    });
  }, []);

  const handleTabChange = useCallback((tab: LibraryTab) => {
    setActiveTab(tab);
    setConfirmCloseId(null);
  }, []);

  const handleSearchKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLInputElement>) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      if (query.length > 0) {
        setQuery('');
      } else {
        onClose();
      }
    },
    [query, onClose]
  );

  const handleCloseWindowTap = useCallback(
    (win: RemoteScreenWindow) => {
      if (!onCloseWindow) return;
      if (confirmCloseId === win.id) {
        setConfirmCloseId(null);
        onCloseWindow(win);
      } else {
        setConfirmCloseId(win.id);
      }
    },
    [confirmCloseId, onCloseWindow]
  );

  const runningAppNamesLower = useMemo(() => {
    const names = new Set<string>();
    for (const win of windows) {
      const normalized = win.app.trim().toLowerCase();
      if (normalized.length > 0) names.add(normalized);
    }
    return names;
  }, [windows]);

  const runningGroups = useMemo<readonly RunningAppGroup[]>(() => {
    const groupMap = new Map<
      string,
      {
        app: string;
        windows: RemoteScreenWindow[];
        focused: boolean;
        mruIndex: number;
      }
    >();

    windows.forEach((win, index) => {
      const appName = win.app.trim() || win.name.trim() || untitledLabel;
      const existing = groupMap.get(appName);
      if (existing) {
        existing.windows.push(win);
        if (win.focused) existing.focused = true;
      } else {
        groupMap.set(appName, {
          app: appName,
          windows: [win],
          focused: Boolean(win.focused),
          mruIndex: index,
        });
      }
    });

    const groups: RunningAppGroup[] = [];
    for (const entry of groupMap.values()) {
      const orderedWindows = [...entry.windows].sort((a, b) => {
        const aFocused = a.focused ? 1 : 0;
        const bFocused = b.focused ? 1 : 0;
        return bFocused - aFocused;
      });

      if (!isSearching) {
        groups.push({
          app: entry.app,
          windows: orderedWindows,
          focused: entry.focused,
          pinned: pinnedSet.has(entry.app),
          mruIndex: entry.mruIndex,
          matchScore: 0,
        });
        continue;
      }

      const appScore = scoreAppSearch(entry.app, trimmedQuery);
      const matchedWindows: RemoteScreenWindow[] = [];
      let bestScore = appScore;

      for (const win of orderedWindows) {
        const winScore = Math.max(
          scoreAppSearch(win.name, trimmedQuery),
          scoreAppSearch(`${entry.app} ${win.name}`, trimmedQuery)
        );
        if (winScore > 0) {
          matchedWindows.push(win);
          if (winScore > bestScore) bestScore = winScore;
        }
      }

      if (matchedWindows.length === 0 && appScore === 0) {
        continue;
      }

      groups.push({
        app: entry.app,
        windows: matchedWindows.length > 0 ? matchedWindows : orderedWindows,
        focused: entry.focused,
        pinned: pinnedSet.has(entry.app),
        mruIndex: entry.mruIndex,
        matchScore: bestScore,
      });
    }

    groups.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (isSearching && a.matchScore !== b.matchScore) return b.matchScore - a.matchScore;
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      return a.mruIndex - b.mruIndex;
    });

    return groups;
  }, [windows, untitledLabel, isSearching, trimmedQuery, pinnedSet]);

  const filteredApps = useMemo<readonly RankedAppItem[]>(() => {
    const ranked: RankedAppItem[] = [];
    apps.forEach((item, index) => {
      const score = isSearching ? scoreAppSearch(item.name, trimmedQuery) : 1;
      if (isSearching && score === 0) return;
      ranked.push({
        item,
        pinned: pinnedSet.has(item.name),
        running: Boolean(item.running) || runningAppNamesLower.has(item.name.trim().toLowerCase()),
        matchScore: score,
        index,
      });
    });

    ranked.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (isSearching && a.matchScore !== b.matchScore) return b.matchScore - a.matchScore;
      return a.index - b.index;
    });

    return ranked;
  }, [apps, isSearching, trimmedQuery, pinnedSet, runningAppNamesLower]);

  const gridClassName = cn('grid grid-cols-1 gap-2', !isPortrait ? 'sm:grid-cols-2' : '');

  return (
    <div
      data-enso="screen-app-library"
      onPointerDown={(ev) => ev.stopPropagation()}
      className={cn(
        'flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-neutral-950/95 text-white shadow-2xl backdrop-blur-xl select-none',
        className
      )}
    >
      {/* Top bar: search input + refresh + close */}
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5">
        <div className="relative flex flex-1 items-center">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 z-10 h-3.5 w-3.5 text-white/45"
          />
          <input
            type="text"
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            onKeyDown={handleSearchKeyDown}
            data-enso="app-library-search"
            placeholder={t('Search apps & windows…')}
            aria-label={t('Search apps & windows…')}
            className="h-8 w-full rounded-lg border border-white/10 bg-white/8 pr-7 pl-8 text-xs text-white placeholder:text-white/45 focus:border-sky-400/50 focus:bg-white/12 focus:outline-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('Clear search')}
              className="absolute right-1.5 flex h-5 w-5 touch-manipulation items-center justify-center rounded text-white/50 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <button
          type="button"
          data-enso="app-library-refresh"
          onClick={onRefresh}
          aria-label={t('Refresh sources')}
          title={t('Refresh sources')}
          className="flex h-8 w-8 shrink-0 touch-manipulation items-center justify-center rounded-lg border border-white/10 bg-white/8 text-white/75 transition-colors hover:bg-white/15 hover:text-white"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          data-enso="app-library-close"
          onClick={onClose}
          aria-label={t('Close')}
          title={t('Close')}
          className="flex h-8 w-8 shrink-0 touch-manipulation items-center justify-center rounded-lg border border-white/10 bg-white/8 text-white/75 transition-colors hover:bg-white/15 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Displays strip */}
      {(displays.length > 0 ||
        ((virtualDisplaySupported || virtualDisplaySetup) && onToggleVirtualDisplay)) && (
        // 横向滚动的行最小高度为 0，纵向空间不够时会先被压扁
        <div
          data-enso="app-library-displays"
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-white/10 px-3 py-2"
        >
          {displays.map((display) => {
            const active = activeSourceId === display.id;
            const isVirtual = Boolean(
              virtualDisplaySourceId && display.id === virtualDisplaySourceId
            );
            const label = isVirtual ? t('Virtual screen') : screenSourceLabel(display, t);
            if (isVirtual && onToggleVirtualDisplay) {
              return (
                <div
                  key={display.id}
                  className={cn(
                    'inline-flex shrink-0 items-stretch overflow-hidden rounded-lg border text-xs transition-colors',
                    active
                      ? 'border-sky-400/50 bg-sky-500/20 text-sky-100'
                      : 'border-white/10 bg-white/6 text-white/80'
                  )}
                >
                  <button
                    type="button"
                    data-enso={`app-library-display-${display.id}`}
                    aria-pressed={active}
                    onClick={() => onSelectSource(display)}
                    className={cn(
                      'flex touch-manipulation items-center gap-1.5 px-2.5 py-1.5 transition-colors',
                      active ? 'hover:bg-sky-500/25' : 'hover:bg-white/12 hover:text-white'
                    )}
                  >
                    <Monitor className="h-3.5 w-3.5 shrink-0 opacity-80" />
                    <span className="max-w-36 truncate font-medium">{label}</span>
                    <span className="font-mono text-[10px] text-white/55">
                      {display.width}×{display.height}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-enso="app-library-virtual-display-close"
                    disabled={virtualDisplayBusy}
                    onClick={onToggleVirtualDisplay}
                    aria-label={t('Close virtual screen')}
                    title={t('Close virtual screen')}
                    className={cn(
                      'flex touch-manipulation items-center justify-center border-l px-2 transition-colors disabled:opacity-50',
                      active
                        ? 'border-sky-400/30 text-sky-100/80 hover:bg-red-500/25 hover:text-red-200'
                        : 'border-white/10 text-white/60 hover:bg-red-500/25 hover:text-red-200'
                    )}
                  >
                    {virtualDisplayBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <X className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              );
            }
            return (
              <button
                key={display.id}
                type="button"
                data-enso={`app-library-display-${display.id}`}
                aria-pressed={active}
                onClick={() => onSelectSource(display)}
                className={cn(
                  'flex shrink-0 touch-manipulation items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                  active
                    ? 'border-sky-400/50 bg-sky-500/20 text-sky-100'
                    : 'border-white/10 bg-white/6 text-white/80 hover:bg-white/12 hover:text-white'
                )}
              >
                <Monitor className="h-3.5 w-3.5 shrink-0 opacity-80" />
                <span className="max-w-36 truncate font-medium">{label}</span>
                <span className="font-mono text-[10px] text-white/55">
                  {display.width}×{display.height}
                </span>
              </button>
            );
          })}
          {!virtualDisplaySourceId &&
            (virtualDisplaySupported || virtualDisplaySetup) &&
            onToggleVirtualDisplay && (
              <button
                type="button"
                disabled={virtualDisplayBusy}
                data-enso="app-library-virtual-display-add"
                onClick={onToggleVirtualDisplay}
                className="flex shrink-0 touch-manipulation items-center gap-1.5 rounded-lg border border-dashed border-sky-400/45 bg-sky-500/10 px-2.5 py-1.5 text-xs font-medium text-sky-200 transition-colors hover:bg-sky-500/20 disabled:opacity-50"
              >
                {virtualDisplayBusy ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{virtualDisplayBusy ? t('Creating…') : t('Virtual screen')}</span>
              </button>
            )}
        </div>
      )}

      {/* Tabs: Running / All Apps */}
      <div role="tablist" className="flex items-center gap-1 border-b border-white/10 px-3 py-2">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'running'}
          data-enso="app-library-tab-running"
          onClick={() => handleTabChange('running')}
          className={cn(
            'flex h-7 touch-manipulation items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors',
            activeTab === 'running'
              ? 'bg-sky-500 text-white'
              : 'bg-white/6 text-white/70 hover:bg-white/12 hover:text-white'
          )}
        >
          <AppWindow className="h-3.5 w-3.5" />
          <span>{t('Running')}</span>
          <span className="rounded bg-black/20 px-1.5 py-0.25 font-mono text-[10px]">
            {runningGroups.length}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'all'}
          data-enso="app-library-tab-all"
          onClick={() => handleTabChange('all')}
          className={cn(
            'flex h-7 touch-manipulation items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors',
            activeTab === 'all'
              ? 'bg-sky-500 text-white'
              : 'bg-white/6 text-white/70 hover:bg-white/12 hover:text-white'
          )}
        >
          <LayoutGrid className="h-3.5 w-3.5" />
          <span>{t('All Apps')}</span>
          <span className="rounded bg-black/20 px-1.5 py-0.25 font-mono text-[10px]">
            {filteredApps.length}
          </span>
        </button>
      </div>

      {/* Main scrollable content */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {activeTab === 'running' ? (
          runningGroups.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center text-xs text-white/50">
              {isSearching ? t('No matching apps or windows') : t('No running windows')}
            </div>
          ) : (
            <div data-enso="app-library-running-grid" className={gridClassName}>
              {runningGroups.map((group) => (
                <div
                  key={group.app}
                  data-enso={`app-library-app-card-${group.app}`}
                  className="flex flex-col rounded-xl border border-white/10 bg-white/[0.04] p-2"
                >
                  {/* App card header */}
                  <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          group.focused ? 'bg-sky-400' : 'bg-emerald-400/75'
                        )}
                      />
                      <span className="truncate text-xs font-semibold text-white/95">
                        {group.app}
                      </span>
                    </div>

                    <button
                      type="button"
                      data-enso={`app-library-pin-${group.app}`}
                      aria-pressed={group.pinned}
                      aria-label={group.pinned ? t('Unpin') : t('Pin')}
                      title={group.pinned ? t('Unpin') : t('Pin')}
                      onClick={() => togglePin(group.app)}
                      className={cn(
                        'flex h-6 w-6 shrink-0 touch-manipulation items-center justify-center rounded-md transition-colors',
                        group.pinned
                          ? 'bg-amber-400/20 text-amber-300 hover:bg-amber-400/30'
                          : 'text-white/40 hover:bg-white/10 hover:text-white/80'
                      )}
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  </div>

                  {/* Window rows */}
                  <div className="flex flex-col gap-1">
                    {group.windows.map((win) => {
                      const isActive = activeSourceId === win.id;
                      const isFitted = fittedWindowId === win.id;
                      const isConfirmingClose = confirmCloseId === win.id;
                      const showFitControl = Boolean(onFitWindow || (isFitted && onRestoreWindows));

                      return (
                        <div
                          key={win.id}
                          className={cn(
                            'flex items-center gap-1 rounded-lg p-1 transition-colors',
                            isActive
                              ? 'bg-sky-500/20 ring-1 ring-sky-400/40'
                              : 'bg-white/[0.03] hover:bg-white/[0.08]'
                          )}
                        >
                          <button
                            type="button"
                            data-enso={`app-library-window-${win.id}`}
                            onClick={() => onSelectSource(win)}
                            className="min-w-0 flex-1 touch-manipulation truncate px-1.5 py-1 text-left text-xs text-white/90"
                          >
                            {win.name || group.app}
                          </button>

                          {showFitControl && (
                            <button
                              type="button"
                              data-enso={`app-library-fit-${win.id}`}
                              disabled={Boolean(windowFitBusy)}
                              aria-label={isFitted ? t('Restore windows') : t('Fit to screen')}
                              title={isFitted ? t('Restore windows') : t('Fit to screen')}
                              onClick={() => {
                                if (isFitted) {
                                  onRestoreWindows?.();
                                } else {
                                  onFitWindow?.(win);
                                }
                              }}
                              className={cn(
                                'flex h-6 shrink-0 touch-manipulation items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                                isFitted
                                  ? 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-500/35'
                                  : 'bg-white/8 text-white/75 hover:bg-white/15 hover:text-white'
                              )}
                            >
                              {windowFitBusy === 'fitting' && fittingWindowId === win.id ? (
                                <>
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  <span>{t('Fitting…')}</span>
                                </>
                              ) : windowFitBusy === 'restoring' && isFitted ? (
                                <>
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  <span>{t('Restoring…')}</span>
                                </>
                              ) : isFitted ? (
                                <>
                                  <RotateCcw className="h-3 w-3" />
                                  <span>{t('Restore')}</span>
                                </>
                              ) : (
                                <>
                                  <Maximize2 className="h-3 w-3" />
                                  <span>{t('Fit')}</span>
                                </>
                              )}
                            </button>
                          )}

                          {onMoveWindowToVirtual && (
                            <button
                              type="button"
                              data-enso={`screen-move-to-virtual-${win.id}`}
                              onClick={() => onMoveWindowToVirtual(win)}
                              className="h-6 shrink-0 touch-manipulation rounded-md bg-sky-500/20 px-1.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/35"
                            >
                              {t('Move to this screen')}
                            </button>
                          )}

                          {onCloseWindow && (
                            <button
                              type="button"
                              data-enso={`app-library-close-${win.id}`}
                              data-confirming={isConfirmingClose ? 'true' : undefined}
                              aria-label={isConfirmingClose ? t('Confirm') : t('Close window')}
                              title={isConfirmingClose ? t('Confirm') : t('Close window')}
                              onClick={() => handleCloseWindowTap(win)}
                              className={cn(
                                'flex h-6 shrink-0 touch-manipulation items-center justify-center rounded-md text-[11px] font-medium transition-colors',
                                isConfirmingClose
                                  ? 'bg-red-500/30 px-2 text-red-100 ring-1 ring-red-400/50 hover:bg-red-500/40'
                                  : 'w-6 bg-white/8 text-white/60 hover:bg-red-500/20 hover:text-red-200'
                              )}
                            >
                              {isConfirmingClose ? t('Confirm') : <X className="h-3 w-3" />}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : filteredApps.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center text-xs text-white/50">
            {isSearching ? t('No matching apps or windows') : t('No apps found')}
          </div>
        ) : (
          <div data-enso="app-library-apps-grid" className={gridClassName}>
            {filteredApps.map(({ item, pinned, running }) => (
              <div
                key={item.path ? `${item.name}:${item.path}` : item.name}
                data-enso={`app-library-app-item-${item.name}`}
                className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] p-1.5 transition-colors hover:bg-white/[0.08]"
              >
                <button
                  type="button"
                  data-enso={`app-library-launch-${item.name}`}
                  onClick={() => onLaunchApp?.(item.name)}
                  className="flex min-w-0 flex-1 touch-manipulation items-center gap-2 px-1.5 py-1 text-left"
                >
                  <span
                    aria-hidden="true"
                    data-enso={running ? 'app-library-running-dot' : undefined}
                    className={cn(
                      'h-2 w-2 shrink-0 rounded-full',
                      running ? 'bg-emerald-400' : 'bg-white/15'
                    )}
                  />
                  <span className="truncate text-xs font-medium text-white/90">{item.name}</span>
                </button>

                <button
                  type="button"
                  data-enso={`app-library-pin-${item.name}`}
                  aria-pressed={pinned}
                  aria-label={pinned ? t('Unpin') : t('Pin')}
                  title={pinned ? t('Unpin') : t('Pin')}
                  onClick={() => togglePin(item.name)}
                  className={cn(
                    'flex h-6 w-6 shrink-0 touch-manipulation items-center justify-center rounded-md transition-colors',
                    pinned
                      ? 'bg-amber-400/20 text-amber-300 hover:bg-amber-400/30'
                      : 'text-white/40 hover:bg-white/10 hover:text-white/80'
                  )}
                >
                  <Pin className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
