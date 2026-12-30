import {
  buildSideQuestionFirstMessage,
  buildSideQuestionRolePrompt,
  canPromoteSideQuestion,
  formatSideQuestionHandoff,
  readSideQuestionBoundaryIndex,
  resolveSideQuestionTitle,
  snapshotMainConversation,
} from '@shared/btw';
import { resolveChatModel, scopedDefaultModels } from '@shared/defaultModel';
import { formatQuoteBlock } from '@shared/quoteBlock';
import { isVirtualRef } from '@shared/virtualModels';
import type { DockviewPanelApi } from 'dockview-react';
import {
  ArrowUpRight,
  CornerUpLeft,
  GitBranch,
  MessageCircleQuestion,
  Pencil,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ApprovalBar } from '@/components/chat/ApprovalBar';
import { AskBar } from '@/components/chat/AskBar';
import { ChatSessionTimeline } from '@/components/chat/ChatSessionTimeline';
import { Composer } from '@/components/chat/Composer';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import {
  insertComposerQuote,
  insertComposerText,
  requestFocusComposer,
} from '@/components/chat/composerMentionBridge';
import { MarkdownLinkContext } from '@/components/chat/Markdown';
import { MessageQueue } from '@/components/chat/MessageQueue';
import { CHAT_COL, type MessageTimelineHandle } from '@/components/chat/MessageTimeline';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { RetryBar } from '@/components/chat/RetryBar';
import { StatsLine } from '@/components/chat/StatsLine';
import { sentHistory } from '@/components/chat/sentHistory';
import { resolveSessionUsageAccount } from '@/components/chat/sessionUsageAccount';
import { TaskBar } from '@/components/chat/TaskBar';
import { addToast } from '@/components/ui/toast';
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { closeSideQuestionTab } from '@/lib/sidePanelDock';
import { useMaterializedProviders, useUsableProviders } from '@/stores/modelDirectory/useProviders';
import { oauthCredentialContext, useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSessionsStore } from '@/stores/sessions';
import { chatSurfaceBusy } from '@/stores/sessions/messageCache';
import { PERSISTENT_RE, sideQuestionThinking } from '@/stores/sessions/persistentMode';
import { useSettingsStore } from '@/stores/settings';

export function BtwView({
  conversationId: parentConversationId,
  panelApi,
}: {
  conversationId: string;
  panelApi: DockviewPanelApi;
}) {
  const { t } = useI18n();
  const sessionId = panelApi.id.startsWith('btw:') ? panelApi.id.slice(4) : panelApi.id;
  const providers = useMaterializedProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const defaultModel = useSettingsStore((state) => state.defaultModel);
  const projects = useSettingsStore((state) => state.projects);
  const projectGroups = useSettingsStore((state) => state.projectGroups);
  const oauthSnapshot = useOauthCredentialStore((state) => state.snapshot);
  const enabledProviders = useUsableProviders();

  const [promoting, setPromoting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);

  const conversation = useSessionsStore(
    useShallow((state) => state.conversations[sessionId] ?? null)
  );
  const parent = useSessionsStore(
    useShallow((state) => {
      const p = state.conversations[parentConversationId];
      if (!p) return null;
      return {
        id: p.id,
        projectId: p.projectId,
        archived: p.archived,
        sideQuestionTitles: p.sideQuestionTitles,
      };
    })
  );

  const boundaryIndex = useMemo(() => {
    if (conversation?.btwBoundaryIndex !== undefined) return conversation.btwBoundaryIndex;
    return readSideQuestionBoundaryIndex(conversation?.customEntries ?? []) ?? 0;
  }, [conversation?.btwBoundaryIndex, conversation?.customEntries]);

  const rawSideTitle = useMemo(
    () => resolveSideQuestionTitle(parent, sessionId, conversation?.title),
    [parent, sessionId, conversation?.title]
  );
  const displayTitle = rawSideTitle || t('Side Question');
  const quoteSourceLabel = rawSideTitle
    ? t('Side Question: {{title}}', { title: rawSideTitle })
    : t('Side Question');

  const projectId = conversation?.projectId ?? parent?.projectId;
  const project = useMemo(
    () => projects.find((entry) => entry.id === projectId),
    [projectId, projects]
  );
  const conversationDefaults = useMemo(
    () => scopedDefaultModels(project, projectGroups),
    [project, projectGroups]
  );
  const modelResolution = useMemo(
    () =>
      resolveChatModel({
        defaultModel,
        ...conversationDefaults,
        lastProviderId: conversation?.lastProviderId,
        lastModelId: conversation?.lastModelId,
        providers,
        credentials: oauthCredentialContext(oauthSnapshot),
        virtualModels,
      }),
    [
      virtualModels,
      conversation?.lastModelId,
      conversation?.lastProviderId,
      conversationDefaults,
      defaultModel,
      oauthSnapshot,
      providers,
    ]
  );
  const provider =
    modelResolution.source === 'none'
      ? undefined
      : enabledProviders.find((entry) => entry.id === modelResolution.providerId);
  const effectiveModelId = modelResolution.source === 'none' ? '' : modelResolution.modelId;
  const selectedProviderId =
    modelResolution.source === 'none'
      ? ''
      : isVirtualRef(modelResolution)
        ? modelResolution.providerId
        : (provider?.id ?? '');

  const visibleMessages = useMemo(() => {
    const msgs = conversation?.messages ?? [];
    const base = conversation?.historyBaseIndex ?? 0;
    const offset = boundaryIndex > 0 ? Math.max(0, boundaryIndex - base) : 0;
    return offset > 0 ? msgs.slice(offset) : msgs;
  }, [conversation?.messages, conversation?.historyBaseIndex, boundaryIndex]);

  const handoff = useMemo(
    () =>
      formatSideQuestionHandoff({
        sideQuestionId: sessionId,
        title: displayTitle,
        messages: visibleMessages,
      }),
    [sessionId, displayTitle, visibleMessages]
  );

  const promoteCheck = useMemo(
    () =>
      canPromoteSideQuestion({
        btw: conversation,
        parent: parent ? { archived: parent.archived } : undefined,
      }),
    [conversation, parent]
  );

  const timelineRef = useRef<MessageTimelineHandle>(null);
  const running = conversation?.status === 'running';
  const busy =
    promoting ||
    deleting ||
    (conversation
      ? chatSurfaceBusy({
          started: conversation.started,
          sessionFile: conversation.sessionFile,
          messages: conversation.messages,
          spawning: conversation.spawning,
          status: conversation.status,
          historyLoadAttempted: conversation.historyLoadAttempted,
        })
      : true);

  const slashCommands = useMemo(() => {
    const compact = {
      name: '/compact',
      description: t('Compact the context now (/compact [summary focus])'),
    };
    const seen = new Set([compact.name]);
    return [
      compact,
      ...(conversation?.commands ?? []).filter((command) => !seen.has(command.name)),
    ];
  }, [conversation?.commands, t]);

  // 挂载时初始化草稿支线，或唤醒冷启动的已持久化支线，并消费挂起的选中引用
  useEffect(() => {
    const sessions = useSessionsStore.getState();
    const existing = sessions.conversations[sessionId];
    const parentConv = sessions.conversations[parentConversationId];
    const settings = useSettingsStore.getState();
    if (!existing) {
      sessions.ensureBtwConversation({
        id: sessionId,
        projectId: parentConv?.projectId ?? '',
        btwParentId: parentConversationId,
        rolePrompt: buildSideQuestionRolePrompt(),
        forkFrom: parentConversationId,
        lastProviderId: parentConv?.lastProviderId ?? settings.defaultModel?.providerId,
        lastModelId: parentConv?.lastModelId ?? settings.defaultModel?.modelId,
        reasoningEnabled: parentConv?.reasoningEnabled ?? settings.defaultReasoningEnabled,
        thinkingLevel: sideQuestionThinking(
          parentConv?.thinkingLevel ?? settings.defaultThinkingLevel,
          parentConv?.resolvedThinkingLevel
        ),
        approvalMode: parentConv?.approvalMode ?? 'full',
        presetId: parentConv?.presetId,
      });
    } else if (!existing.started && !existing.spawning && existing.sessionFile) {
      void sessions.resumeBtwConversation(sessionId);
    }

    const pendingQuotes = sessions.consumeSideQuestionQuotes(parentConversationId);
    if (pendingQuotes.length > 0) {
      const formatted = pendingQuotes.map((quote) => formatQuoteBlock(quote)).join('\n');
      useSessionsStore.setState((state) => {
        const current = state.conversations[sessionId];
        if (!current) return state;
        return {
          conversations: {
            ...state.conversations,
            [sessionId]: {
              ...current,
              draftText: [current.draftText, formatted].filter(Boolean).join('\n\n'),
              draftAppend: true,
            },
          },
        };
      });
    }
  }, [parentConversationId, sessionId]);

  useEffect(() => {
    panelApi.setTitle(displayTitle);
  }, [panelApi, displayTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const startTitleEdit = () => {
    setTitleDraft(displayTitle);
    setEditingTitle(true);
  };

  const commitTitleEdit = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === displayTitle) return;
    useSessionsStore.getState().renameSideQuestion(sessionId, trimmed);
  };

  const handleInsertToMain = () => {
    if (!handoff || parent?.archived) return;
    const inserted =
      insertComposerQuote({ type: 'quote', ...handoff.quote }) || insertComposerText(handoff.body);
    if (!inserted) {
      addToast({ type: 'warning', title: t('No Composer for this selection') });
      return;
    }
    requestFocusComposer();
  };

  const handlePromote = () => {
    if (!promoteCheck.ok || promoting) return;
    setPromoting(true);
    void useSessionsStore
      .getState()
      .promoteSideQuestion(sessionId)
      .then((res) => {
        if (!res.ok) {
          addToast({
            type: 'error',
            title: t('Failed to promote side question'),
            description: res.error,
          });
          return;
        }
        closeSideQuestionTab(parentConversationId, sessionId);
      })
      .finally(() => {
        setPromoting(false);
      });
  };

  const handleConfirmDelete = () => {
    if (running || deleting) return;
    setDeleting(true);
    void useSessionsStore
      .getState()
      .deleteSideQuestion(sessionId)
      .then((res) => {
        if (!res.ok) {
          addToast({
            type: 'error',
            title: t('Failed to delete side question'),
            description: res.error,
          });
          return;
        }
        closeSideQuestionTab(parentConversationId, sessionId);
      })
      .finally(() => {
        setDeleting(false);
      });
  };

  const canInsert = Boolean(handoff) && !parent?.archived;
  const insertTooltip = parent?.archived
    ? t('Unarchive the main conversation to insert')
    : t('Insert into main conversation');
  const promoteTooltip = promoteCheck.ok
    ? t('Continue as new conversation')
    : promoteCheck.reason === 'running' || promoteCheck.reason === 'queued'
      ? t('Wait for side question to finish')
      : promoteCheck.reason === 'parent-archived'
        ? t('Unarchive the main conversation first')
        : t('Send a message first');

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="@container flex h-[36px] shrink-0 items-center gap-1 border-b px-2">
        <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          {editingTitle ? (
            <input
              ref={titleInputRef}
              type="text"
              data-testid="side-question-title-input"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.currentTarget.value)}
              onBlur={commitTitleEdit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitTitleEdit();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setEditingTitle(false);
                }
              }}
              className="h-6 w-full rounded border border-input bg-background px-1.5 text-xs text-foreground outline-none focus:border-brand"
            />
          ) : (
            <button
              type="button"
              data-testid="side-question-title"
              onClick={startTitleEdit}
              onDoubleClick={startTitleEdit}
              title={t('Rename side question')}
              className="group inline-flex max-w-full items-center gap-1 rounded px-1 py-0.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <span className="truncate">{displayTitle}</span>
              <Pencil className="h-3 w-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {running ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-testid="side-question-tab-stop"
                    aria-label={t('Stop')}
                    onClick={() => void useSessionsStore.getState().abort(sessionId)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-destructive transition-colors hover:bg-destructive/10"
                  />
                }
              >
                <Square className="h-3 w-3 fill-current" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">{t('Stop')}</TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <button
                type="button"
                data-testid="side-question-insert-to-main"
                disabled={!canInsert}
                aria-label={insertTooltip}
                onClick={handleInsertToMain}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              >
                <CornerUpLeft className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden @xs:inline">{t('Insert')}</span>
              </button>
            </TooltipTrigger>
            <TooltipPopup side="bottom">{insertTooltip}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <button
                type="button"
                data-testid="side-question-tab-promote"
                disabled={!promoteCheck.ok || promoting}
                aria-label={promoteTooltip}
                onClick={handlePromote}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              >
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden @xs:inline">{t('Promote to chat')}</span>
              </button>
            </TooltipTrigger>
            <TooltipPopup side="bottom">{promoteTooltip}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <button
                type="button"
                data-testid="side-question-tab-delete"
                disabled={running || deleting}
                aria-label={t('Delete side question')}
                onClick={() => setDeleteDialogOpen(true)}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:pointer-events-none disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipPopup side="bottom">{t('Delete side question')}</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {boundaryIndex > 0 ? (
        <div
          data-testid="side-question-fork-banner"
          className="flex shrink-0 items-center gap-1.5 border-b border-border/50 bg-muted/30 px-3 py-1 text-[11px] text-muted-foreground"
        >
          <GitBranch className="h-3 w-3 shrink-0" />
          <span className="truncate">{t('Branched from main conversation')}</span>
        </div>
      ) : null}

      {conversation ? (
        <ChatSessionTimeline
          conversationId={sessionId}
          cwd={project?.path}
          emptyTitle={t('Side Question')}
          timelineRef={timelineRef}
          quotable
          canSideQuestion={false}
          quoteSourceLabel={quoteSourceLabel}
          startMessageIndex={boundaryIndex}
          peek
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center text-muted-foreground">
          <MessageCircleQuestion className="h-5 w-5" />
          <p className="text-xs">
            {t('Ask a quick question without interrupting the main conversation.')}
          </p>
        </div>
      )}

      <div className="@container pt-1">
        <div className={CHAT_COL}>
          {conversation?.retry ? (
            <RetryBar
              retry={conversation.retry}
              onCancel={() => void window.electronAPI.agent.abortRetry(sessionId)}
            />
          ) : null}
          <MarkdownLinkContext.Provider
            value={
              projectId
                ? {
                    conversationId: sessionId,
                    projectId,
                    ...(project?.path ? { cwd: project.path } : {}),
                  }
                : null
            }
          >
            <TaskBar
              key={sessionId}
              sessionId={sessionId}
              tasks={conversation?.backgroundTasks ?? []}
              subagents={conversation?.subagents ?? []}
            />
          </MarkdownLinkContext.Provider>
          <ApprovalBar
            approvals={conversation?.pendingApprovals ?? []}
            allowSession
            onRespond={(requestId, decision) =>
              void window.electronAPI.agent.respondApproval(sessionId, requestId, decision)
            }
          />
          <AskBar
            asks={conversation?.pendingAsks ?? []}
            onAnswer={(requestId, answer) =>
              void window.electronAPI.agent.respondAsk(sessionId, requestId, answer)
            }
          />
          <MessageQueue conversationId={sessionId} queued={conversation?.queuedMessages ?? []} />
          <Composer
            isolated
            mentionConversationId={project ? parentConversationId : undefined}
            commands={slashCommands}
            running={running}
            busy={busy}
            locked={(conversation?.pendingApprovals ?? []).length > 0}
            focusKey={sessionId}
            injectedDraft={conversation?.draftText}
            injectedImages={conversation?.draftImages}
            injectedDraftAppend={conversation?.draftAppend}
            onDraftConsumed={() => useSessionsStore.getState().clearDraft(sessionId)}
            queuedCount={conversation?.queuedMessages?.length ?? 0}
            onSteerQueued={() => useSessionsStore.getState().steerQueued(sessionId)}
            getSentHistory={() => sentHistory(useSessionsStore.getState().conversations[sessionId])}
            autoFocus={false}
            placeholder={t('Ask a side question…')}
            toolbar={
              <ModelPicker
                providers={enabledProviders}
                recordRecent
                activeAccount={resolveSessionUsageAccount(providers, conversation ?? undefined)}
                virtualModels={virtualModels}
                providerId={selectedProviderId}
                modelId={effectiveModelId}
                reasoningEnabled={conversation?.reasoningEnabled ?? false}
                thinkingLevel={
                  sideQuestionThinking(
                    conversation?.thinkingLevel,
                    conversation?.resolvedThinkingLevel
                  ) ?? 'medium'
                }
                onSelect={(pid, mid) => useSessionsStore.getState().setModel(sessionId, pid, mid)}
                onReasoningChange={(enabled) =>
                  useSessionsStore.getState().setReasoning(sessionId, enabled)
                }
                onThinkingChange={(level) =>
                  useSessionsStore.getState().setThinking(sessionId, level)
                }
                side="top"
              />
            }
            onSend={(payload) => {
              if (!selectedProviderId || !effectiveModelId || !project) return false;
              if (PERSISTENT_RE.test(payload.text.trim())) {
                addToast({
                  type: 'error',
                  title: t('Persistent mode is unavailable in this chat.'),
                });
                return false;
              }
              timelineRef.current?.scrollToBottom();
              const sessions = useSessionsStore.getState();
              const live = sessions.conversations[sessionId];
              const liveParent = sessions.conversations[parentConversationId];
              const isFirstTurn =
                !live?.started &&
                !live?.sessionFile &&
                (live?.messages.length ?? 0) <= boundaryIndex;
              const fallbackSnapshot =
                isFirstTurn && liveParent && !liveParent.started && !liveParent.sessionFile
                  ? snapshotMainConversation(liveParent.messages)
                  : undefined;
              const textToSend = isFirstTurn
                ? buildSideQuestionFirstMessage(payload.text, { fallbackSnapshot })
                : payload.text;
              void sessions
                .send(
                  textToSend,
                  {
                    providerId: selectedProviderId,
                    modelId: effectiveModelId,
                    cwd: project.path,
                  },
                  payload.images,
                  sessionId
                )
                .then((error) => {
                  if (error) {
                    addToast({
                      type: 'error',
                      title: t('Failed to start side question'),
                      description: error,
                    });
                  }
                });
              return true;
            }}
            onAbort={() => void useSessionsStore.getState().abort(sessionId)}
          />
          <StatsLine conversationId={sessionId} cwd={project?.path} />
        </div>
      </div>

      <ConfirmDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title={t('Delete side question?')}
        description={t(
          'Are you sure you want to delete this side question? This cannot be undone.'
        )}
        confirmLabel={t('Delete')}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
