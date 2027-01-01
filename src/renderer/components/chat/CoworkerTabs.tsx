import { coworkerTabTone } from '@shared/conversationDotTone';
import { Bot, MessageCircle, Pencil, Plus, RefreshCw, X, Zap } from 'lucide-react';
import * as React from 'react';
import { ChromeRow } from '@/components/app/WindowChrome';
import { ConversationStatusIndicator } from '@/components/chat/ConversationStatusIndicator';
import { ConversationTitleEdit } from '@/components/chat/ConversationTitleEdit';
import { PureModeToggleButton } from '@/components/chat/PureModeToggleButton';
import { reloadConversationFromMenu } from '@/components/chat/reloadConversationAction';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';
import { selectCoworkerTabConversations } from '@/stores/sessions/sidebarDirectory';
import { HireCoworkerDialog } from './HireCoworkerDialog';

/**
 * 聊天区顶部 tab 条：主会话 + 每个 coworker 一个 tab。
 * tab 只能切换,不能关闭;「解雇」是显式销毁动作(hover 出 X,带确认),避免幽灵态。
 */
export function CoworkerTabs({
  parentId,
  displayedId,
  trailing,
}: {
  parentId: string;
  displayedId: string;
  trailing?: React.ReactNode;
}) {
  const { t } = useI18n();
  const parentTitle = useSessionsStore((state) => state.conversations[parentId]?.title ?? '');
  const parentStarted = useSessionsStore(
    (state) => state.conversations[parentId]?.started === true
  );
  const parentReloading = useSessionsStore(
    (state) => state.conversations[parentId]?.reloading === true
  );
  const parentSpawning = useSessionsStore((state) =>
    Boolean(state.conversations[parentId]?.spawning)
  );
  const coworkers = useSessionsStore((state) =>
    selectCoworkerTabConversations(state.conversations, parentId)
  );
  const [hiring, setHiring] = React.useState(false);

  const tabClass = (active: boolean) =>
    cn(
      'flex min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
      active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/50'
    );

  return (
    <ChromeRow data-enso="session-tabs" className="border-b">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        <RenameableTab
          id={parentId}
          active={displayedId === parentId}
          label={parentTitle || t('New conversation')}
          className={tabClass(displayedId === parentId)}
          leading={<MessageCircle className="h-3 w-3 shrink-0" />}
          reloadDisabled={parentReloading || parentSpawning}
          reloading={parentReloading}
          onSelect={() => useSessionsStore.getState().selectTab(parentId, undefined)}
        />
        {coworkers.map((coworker) => {
          const tone = coworkerTabTone({
            status: coworker.status,
            spawning: coworker.spawning,
            pendingApprovalCount: coworker.pendingApprovalCount,
            pendingAskCount: coworker.pendingAskCount,
          });
          return (
            <div key={coworker.id} className="group/tab relative shrink-0">
              <RenameableTab
                id={coworker.id}
                active={displayedId === coworker.id}
                label={
                  coworker.title ||
                  coworker.child?.agentInstanceName ||
                  coworker.coworkerName ||
                  coworker.id
                }
                className={cn(
                  tabClass(displayedId === coworker.id),
                  displayedId !== coworker.id && 'group-hover/tab:bg-muted/50'
                )}
                leading={
                  coworker.mode === 'task' ? (
                    <Zap className="h-3 w-3 shrink-0" />
                  ) : (
                    <Bot className="h-3 w-3 shrink-0" />
                  )
                }
                trailing={
                  <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center group-hover/tab:invisible">
                    <ConversationStatusIndicator tone={tone} size="sm" />
                  </span>
                }
                reloadDisabled={coworker.reloading || coworker.spawning}
                reloading={coworker.reloading}
                onSelect={() => useSessionsStore.getState().selectTab(parentId, coworker.id)}
              />
              {/* 关闭覆在状态灯槽上，hover 替换而不拉宽 tab */}
              <button
                type="button"
                title={t('Dismiss coworker')}
                className="absolute top-1/2 right-2 hidden h-3 w-3 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-destructive group-hover/tab:flex"
                onClick={() => {
                  if (window.confirm(t('Dismiss this coworker? Its session will be closed.'))) {
                    void useSessionsStore.getState().dismissCoworkerFromUI(parentId, coworker.id);
                  }
                }}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          title={t('Hire coworker')}
          disabled={!parentStarted}
          onClick={() => setHiring(true)}
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      <PureModeToggleButton conversationId={displayedId} />
      {trailing}
      {hiring && <HireCoworkerDialog parentId={parentId} onClose={() => setHiring(false)} />}
    </ChromeRow>
  );
}

function RenameableTab({
  id,
  active,
  label,
  className,
  leading,
  trailing,
  reloadDisabled,
  reloading,
  onSelect,
}: {
  id: string;
  active: boolean;
  label: string;
  className: string;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  /** 重读在途 / spawn 中禁用菜单项，避免与在途读取叠加 */
  reloadDisabled: boolean;
  reloading: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const [renaming, setRenaming] = React.useState(false);
  const tab = (
    <button
      type="button"
      data-ui-slot="coworker-tab"
      aria-pressed={active}
      className={className}
      onClick={() => {
        if (!renaming) onSelect();
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setRenaming(true);
      }}
    >
      {leading}
      {renaming ? (
        <ConversationTitleEdit
          title={label}
          className="max-w-48 text-xs"
          onCommit={(title) => {
            useSessionsStore.getState().renameConversation(id, title);
            setRenaming(false);
          }}
          onCancel={() => setRenaming(false)}
        />
      ) : (
        <span className="max-w-48 truncate">{label}</span>
      )}
      {trailing}
    </button>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger render={tab as React.ReactElement<Record<string, unknown>>} />
      <ContextMenuPopup className="min-w-36">
        <ContextMenuItem onClick={() => setRenaming(true)}>
          <Pencil />
          {t('Rename')}
        </ContextMenuItem>
        <ContextMenuItem
          disabled={reloadDisabled}
          onClick={() => void reloadConversationFromMenu(id, t)}
        >
          <RefreshCw className={reloading ? 'animate-spin' : undefined} />
          {t('Reload conversation')}
        </ContextMenuItem>
      </ContextMenuPopup>
    </ContextMenu>
  );
}
