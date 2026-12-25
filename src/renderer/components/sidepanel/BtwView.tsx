import type { BtwMode } from '@shared/btw';
import {
  buildBtwSystemPrompt,
  buildIncrementalBtwContext,
  buildLearnFirstMessage,
  buildLearnPrompt,
  formatBtwHandoff,
  lastAssistantText,
  prependBtwIncrementalContext,
  snapshotMainConversation,
} from '@shared/btw';
import { resolveChatModel, scopedDefaultModels } from '@shared/defaultModel';
import { isVirtualRef } from '@shared/virtualModels';
import type { DockviewPanelApi } from 'dockview-react';
import { MessageCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ApprovalBar } from '@/components/chat/ApprovalBar';
import { AskBar } from '@/components/chat/AskBar';
import { ChatSessionTimeline } from '@/components/chat/ChatSessionTimeline';
import { Composer } from '@/components/chat/Composer';
import { insertComposerText, requestFocusComposer } from '@/components/chat/composerMentionBridge';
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
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useMaterializedProviders, useUsableProviders } from '@/stores/modelDirectory/useProviders';
import { oauthCredentialContext, useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSessionsStore } from '@/stores/sessions';
import { chatSurfaceBusy } from '@/stores/sessions/messageCache';
import { useSettingsStore } from '@/stores/settings';

export function BtwView({
  conversationId: parentConversationId,
  panelApi,
  learn = false,
}: {
  conversationId: string;
  panelApi: DockviewPanelApi;
  learn?: boolean;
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
  const [mode, setMode] = useState<BtwMode>('contextual');
  const [resetting, setResetting] = useState(false);
  const [initialContext] = useState(() => {
    const parent = useSessionsStore.getState().conversations[parentConversationId];
    const messages = parent?.messages ?? [];
    return {
      snapshot: snapshotMainConversation(messages),
      seenId: buildIncrementalBtwContext({
        messages,
        running: parent?.status === 'running',
        baseIndex: parent?.historyBaseIndex ?? 0,
      }).nextSeenId,
    };
  });
  const snapshot = initialContext.snapshot;
  const seenIdRef = useRef<string | null>(initialContext.seenId);
  const conversation = useSessionsStore(
    useShallow((state) => state.conversations[sessionId] ?? null)
  );
  const title = conversation?.title;
  const projectId = conversation?.projectId;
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
  const lastAssistant = useMemo(
    () => lastAssistantText(conversation?.messages ?? []),
    [conversation?.messages]
  );
  const timelineRef = useRef<MessageTimelineHandle>(null);
  const running = conversation?.status === 'running';
  const busy =
    resetting ||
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

  useEffect(() => {
    const parent = useSessionsStore.getState().conversations[parentConversationId];
    const settings = useSettingsStore.getState();
    useSessionsStore.getState().ensureBtwConversation({
      id: sessionId,
      projectId: parent?.projectId ?? '',
      btwParentId: parentConversationId,
      rolePrompt: learn ? buildLearnPrompt() : buildBtwSystemPrompt('contextual', snapshot),
      ...(learn ? { forkFrom: parentConversationId } : {}),
      lastProviderId: parent?.lastProviderId ?? settings.defaultModel?.providerId,
      lastModelId: parent?.lastModelId ?? settings.defaultModel?.modelId,
      reasoningEnabled: parent?.reasoningEnabled ?? settings.defaultReasoningEnabled,
      thinkingLevel: (() => {
        const inherited = parent?.thinkingLevel ?? settings.defaultThinkingLevel;
        return inherited === 'auto' ? (parent?.resolvedThinkingLevel ?? 'medium') : inherited;
      })(),
      approvalMode: parent?.approvalMode ?? 'full',
      presetId: parent?.presetId,
    });
  }, [parentConversationId, sessionId, snapshot, learn]);

  // 复盘旁路：会话准备好后自动发出首条复盘指令（send 内部完成 spawn + prompt）。
  // 只发一次：messages 出现用户消息（乐观回显）后即停止重试。
  useEffect(() => {
    if (!learn) return;
    const state = useSessionsStore.getState();
    const conversation = state.conversations[sessionId];
    if (!conversation || conversation.messages.length > 0) return;
    if (!project) return;
    const parent = state.conversations[parentConversationId];
    const settings = useSettingsStore.getState();
    const providerId =
      conversation.lastProviderId ?? parent?.lastProviderId ?? settings.defaultModel?.providerId;
    const modelId =
      conversation.lastModelId ?? parent?.lastModelId ?? settings.defaultModel?.modelId;
    if (!providerId || !modelId) return;
    void state.send(
      buildLearnFirstMessage({ forked: true, snapshot }),
      { providerId, modelId, cwd: project.path },
      undefined,
      sessionId
    );
    // snapshot 冻结于挂载时；messages 非空后 effect 自然停止重发
  }, [learn, sessionId, project, parentConversationId, snapshot]);

  useEffect(() => {
    if (title) panelApi.setTitle(title);
  }, [panelApi, title]);

  const changeMode = (next: BtwMode) => {
    if (next === mode || resetting) return;
    setResetting(true);
    void (async () => {
      void useSessionsStore.getState().abort(sessionId);
      await useSessionsStore
        .getState()
        .resetBtwSession(sessionId, buildBtwSystemPrompt(next, snapshot));
      seenIdRef.current = initialContext.seenId;
      setMode(next);
      panelApi.setTitle(t('Btw'));
      setResetting(false);
    })();
  };

  const inject = () => {
    const wrapped = formatBtwHandoff(lastAssistant);
    if (!wrapped) return;
    if (!insertComposerText(wrapped)) {
      addToast({ type: 'warning', title: t('No Composer for this selection') });
      return;
    }
    requestFocusComposer();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {learn ? (
        <div className="flex h-[max(36px,2.25rem)] shrink-0 items-center gap-1 border-b px-2">
          <span className="text-xs font-medium">{t('Learn review')}</span>
          <span className="text-[11px] text-muted-foreground">
            {t('Reviewing this session in a side conversation')}
          </span>
        </div>
      ) : (
        <div className="flex h-[max(36px,2.25rem)] shrink-0 items-center gap-1 border-b px-2">
          <ModeChip
            label={t('Contextual')}
            active={mode === 'contextual'}
            onClick={() => changeMode('contextual')}
          />
          <ModeChip
            label={t('Tangent')}
            active={mode === 'tangent'}
            onClick={() => changeMode('tangent')}
          />
          <button
            type="button"
            className="ml-auto rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
            disabled={!lastAssistant}
            onClick={inject}
          >
            {t('Insert into chat')}
          </button>
        </div>
      )}
      {conversation ? (
        <ChatSessionTimeline
          conversationId={sessionId}
          cwd={project?.path}
          emptyTitle={t('Btw')}
          timelineRef={timelineRef}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center text-muted-foreground">
          <MessageCircle className="h-5 w-5" />
          <p className="text-xs">
            {t('Ask a side question without sending it to the main agent.')}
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
            placeholder={t('Ask aside…')}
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
                  conversation?.thinkingLevel === 'auto'
                    ? (conversation.resolvedThinkingLevel ?? 'medium')
                    : (conversation?.thinkingLevel ?? 'medium')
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
              timelineRef.current?.scrollToBottom();
              let textToSend = payload.text;
              if (!learn && mode === 'contextual') {
                const parent = useSessionsStore.getState().conversations[parentConversationId];
                if (parent) {
                  const incremental = buildIncrementalBtwContext({
                    messages: parent.messages,
                    seenId: seenIdRef.current,
                    running: parent.status === 'running',
                    baseIndex: parent.historyBaseIndex ?? 0,
                  });
                  seenIdRef.current = incremental.nextSeenId;
                  textToSend = prependBtwIncrementalContext(incremental.context, payload.text);
                }
              }
              void useSessionsStore.getState().send(
                textToSend,
                {
                  providerId: selectedProviderId,
                  modelId: effectiveModelId,
                  cwd: project.path,
                },
                payload.images,
                sessionId
              );
              return true;
            }}
            onAbort={() => void useSessionsStore.getState().abort(sessionId)}
          />
          <StatsLine conversationId={sessionId} cwd={project?.path} />
        </div>
      </div>
    </div>
  );
}

function ModeChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        'rounded-md px-2 py-1 text-xs transition-colors',
        active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/50'
      )}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
