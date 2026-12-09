import type {
  SessionBadgeSnapshot,
  SessionBadgeView,
} from '@shared/extensionPlugins/sessionBadges';
import type { StatusTone } from '@shared/extensionPlugins/statusItems';
import { useCallback, useSyncExternalStore } from 'react';
import { openSidePanelPluginView } from '@/lib/sidePanelDock';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';

const EMPTY: readonly SessionBadgeView[] = [];
const EMPTY_PLUGINS: readonly string[] = [];
/** 会话 → 徽标；key 是内容指纹，没变的会话不通知 */
const store = new Map<string, { key: string; badges: readonly SessionBadgeView[] }>();
const listeners = new Map<string, Set<() => void>>();
const pluginListListeners = new Set<() => void>();
let knownPluginIds: readonly string[] = EMPTY_PLUGINS;

function refreshKnownPluginIds(): void {
  const seen = new Set<string>();
  for (const entry of store.values()) {
    for (const badge of entry.badges) seen.add(badge.pluginId);
  }
  const next = [...seen].sort();
  if (
    next.length === knownPluginIds.length &&
    next.every((id, index) => id === knownPluginIds[index])
  ) {
    return;
  }
  knownPluginIds = next.length > 0 ? next : EMPTY_PLUGINS;
  for (const listener of pluginListListeners) listener();
}

export function useKnownBadgePlugins(): readonly string[] {
  const subscribe = useCallback((listener: () => void) => {
    pluginListListeners.add(listener);
    return () => {
      pluginListListeners.delete(listener);
    };
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => knownPluginIds,
    () => EMPTY_PLUGINS
  );
}

/** 套用 Main 推来的全量快照，只通知内容变了（含被清空）的会话行 */
export function applySessionBadges(snapshot: SessionBadgeSnapshot): void {
  const changed: string[] = [];
  const seen = new Set<string>();
  for (const [sessionId, badges] of Object.entries(snapshot)) {
    if (!Array.isArray(badges) || badges.length === 0) continue;
    seen.add(sessionId);
    const key = JSON.stringify(badges);
    if (store.get(sessionId)?.key === key) continue;
    store.set(sessionId, { key, badges });
    changed.push(sessionId);
  }
  for (const sessionId of [...store.keys()]) {
    if (seen.has(sessionId)) continue;
    store.delete(sessionId);
    changed.push(sessionId);
  }
  for (const sessionId of changed)
    for (const listener of listeners.get(sessionId) ?? []) listener();
  if (changed.length > 0) refreshKnownPluginIds();
}

export function sessionBadgesOf(sessionId: string): readonly SessionBadgeView[] {
  return store.get(sessionId)?.badges ?? EMPTY;
}

export function subscribeSessionBadges(sessionId: string, listener: () => void): () => void {
  const set = listeners.get(sessionId) ?? new Set<() => void>();
  listeners.set(sessionId, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(sessionId);
  };
}

/** PluginUiHost 挂载时调用：先取全量，再听推送；推送先到就不用取回的旧快照 */
export function startSessionBadgeSync(api: {
  sessionBadges(): Promise<SessionBadgeSnapshot>;
  onSessionBadges(callback: (snapshot: SessionBadgeSnapshot) => void): () => void;
}): () => void {
  let pushed = false;
  let stopped = false;
  const unsubscribe = api.onSessionBadges((snapshot) => {
    pushed = true;
    applySessionBadges(snapshot);
  });
  void api
    .sessionBadges()
    .then((snapshot) => {
      if (!pushed && !stopped) applySessionBadges(snapshot);
    })
    .catch(() => undefined);
  return () => {
    stopped = true;
    unsubscribe();
    applySessionBadges({});
  };
}

export function useSessionBadges(sessionId: string): readonly SessionBadgeView[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionBadges(sessionId, listener),
    [sessionId]
  );
  const read = () => sessionBadgesOf(sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

const TONE: Record<StatusTone, string> = {
  neutral: 'bg-foreground/10 text-muted-foreground',
  accent: 'bg-primary/15 text-primary',
  success: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  warning: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  danger: 'bg-red-500/15 text-red-600 dark:text-red-400',
};

/** 侧栏会话行上的插件徽标；声明了 view 的可点，切到该会话并打开插件侧栏页面 */
export function PluginSessionBadges({
  conversationId,
  hiddenPluginIds,
}: {
  conversationId: string;
  hiddenPluginIds?: ReadonlySet<string>;
}) {
  const allBadges = useSessionBadges(conversationId);
  const badges =
    hiddenPluginIds && hiddenPluginIds.size > 0
      ? allBadges.filter((badge) => !hiddenPluginIds.has(`plugin:${badge.pluginId}`))
      : allBadges;
  if (badges.length === 0) return null;
  return (
    <span data-enso="session-plugin-badges" className="flex shrink-0 items-center gap-1">
      {badges.map((badge) => {
        const className = cn(
          'inline-block max-w-[6rem] shrink-0 truncate rounded px-1 py-px text-[10px] leading-tight tabular-nums',
          TONE[badge.tone]
        );
        const key = `${badge.pluginId}:${badge.id}`;
        const label = `${badge.text} · ${badge.tooltip}`;
        const { viewId, viewTitle } = badge;
        if (!viewId)
          return (
            <span key={key} className={className} title={badge.tooltip}>
              {badge.text}
            </span>
          );
        return (
          <button
            key={key}
            type="button"
            className={cn(className, 'hover:brightness-95')}
            title={badge.tooltip}
            aria-label={label}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              useSessionsStore.getState().selectConversation(conversationId);
              openSidePanelPluginView({
                conversationId,
                pluginId: badge.pluginId,
                viewId,
                title: viewTitle ?? viewId,
              });
            }}
          >
            {badge.text}
          </button>
        );
      })}
    </span>
  );
}
