import { detectBtwCommand } from '@shared/btw';
import { agentTypeDisplayName } from '@shared/builtinAgents';
import { activeBuiltinSkills } from '@shared/builtinSkills';
import { conversationDotTone, userAskCount } from '@shared/conversationDotTone';
import { resolveChatModel, scopedDefaultModels } from '@shared/defaultModel';
import { presetOverlay } from '@shared/extensionPlugins/preset';
import { planPhase } from '@shared/planMode';
import { projectDisplayName } from '@shared/projectName';
import { formatReminderTooltip } from '@shared/reminders';
import { isBuiltinToolEnabledForProject } from '@shared/types/builtinTools';
import { formatRetryClock, type GoalUpstreamRetry } from '@shared/upstreamRecovery';
import { isVirtualRef, modelDisplayName } from '@shared/virtualModels';
import { Loader2, LocateFixed } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ChromeRow, useShellChrome } from '@/components/app/WindowChrome';
import { SecretaryReturnButton } from '@/components/secretary/SecretaryReturnButton';
import { SecretaryTakeoverControl } from '@/components/secretary/SecretaryTakeover';
import { SecretaryTransferControl } from '@/components/secretary/SecretaryTransfer';
import { addToast } from '@/components/ui/toast';
import { useMemberName } from '@/hooks/useMemberName';
import { toChatMentionCandidates } from '@/hooks/useMentionSearch';
import { useIsMobile } from '@/hooks/useViewport';
import { useI18n } from '@/i18n';
import { closeSideQuestionTab, openSideQuestionTab } from '@/lib/sidePanelDock';
import { unusableDefaultMessage } from '@/lib/unusableModel';
import { useMaterializedProviders, useUsableProviders } from '@/stores/modelDirectory/useProviders';
import { oauthCredentialContext, useOauthCredentialStore } from '@/stores/oauthCredentials';
import { usePendingReminder } from '@/stores/sessionReminders';
import { useSessionsStore } from '@/stores/sessions';
import {
  chatWorkspacePath,
  selectChatChrome,
  selectEmptyChatState,
} from '@/stores/sessions/chatChrome';
import { commandUsageError, GOAL_RE } from '@/stores/sessions/commandUsage';
import {
  canUsePersistentMode,
  isPersistentModel,
  PERSISTENT_RE,
} from '@/stores/sessions/persistentMode';
import { selectChatCandidateConversations } from '@/stores/sessions/sidebarDirectory';
import { requestSidebarReveal } from '@/stores/sessions/sidebarReveal';
import { useSettingsStore } from '@/stores/settings';
import { usePluginSlashCommands } from '../../plugins/commands';
import { ElevationBar } from '../elevation/ElevationPrompt';
import { ApprovalBar } from './ApprovalBar';
import { ApprovalModePicker } from './ApprovalModePicker';
import { AskBar } from './AskBar';
import { ChatSessionTimeline } from './ChatSessionTimeline';
import { ChildRunsButton } from './ChildRunsButton';
import { Composer } from './Composer';
import { ComposerImageButton } from './ComposerImageButton';
import { ComposerToolbarItems } from './ComposerToolbarItems';
import { ConfirmDialog } from './ConfirmDialog';
import { ConversationStatusIndicator } from './ConversationStatusIndicator';
import { CoworkerTabs } from './CoworkerTabs';
import { insertComposerText, requestFocusComposer } from './composerMentionBridge';
import { routeComposerPayload } from './composerRouting';
import { GoalBar } from './GoalBar';
import { extractRecentIntentTurns } from './intentPredictionState';
import { MarkdownLinkContext } from './Markdown';
import { MessageQueue } from './MessageQueue';
import { CHAT_COL, type MessageTimelineHandle } from './MessageTimeline';
import { ModelPicker } from './ModelPicker';
import type { ComposerPayload } from './mentionComposer';
import { PlanBar } from './PlanBar';
import { PlanModeToggle } from './PlanModeToggle';
import { PresetPicker } from './PresetPicker';
import { ProjectCodeTrustBar } from './ProjectCodeTrustBar';
import { ReminderBar } from './ReminderBar';
import { RetryBar } from './RetryBar';
import { StatsLine } from './StatsLine';
import { sentHistory } from './sentHistory';
import { resolveSessionUsageAccount } from './sessionUsageAccount';
import { dedupeSlashCommands } from './skillCompletion';
import { TaskBar } from './TaskBar';
import { TodoBar } from './TodoBar';
import { WorkspaceBadge } from './WorkspaceBadge';
import { WorktreeMissingDialog } from './WorktreeMissingDialog';
import { WorktreePicker } from './WorktreePicker';

/** 虚拟模型最近一次实际路由到的真实模型：取最后一条成功回复记录的 model */
function lastReplyModel(
  messages: readonly { role: string; model?: string; stopReason?: string }[] | undefined
) {
  if (!messages) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || !message.model) continue;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    return message.model;
  }
  return undefined;
}

/** 空会话建议：填入输入框并聚焦，由用户确认后再发送 */
const pickSuggestion = (prompt: string) => {
  if (insertComposerText(prompt)) requestFocusComposer();
};

export function ChatView() {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const shellChrome = useShellChrome();
  const providers = useMaterializedProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const customAgentTypes = useSettingsStore((state) => state.agentTypes);
  const defaultModel = useSettingsStore((state) => state.defaultModel);
  const projects = useSettingsStore((state) => state.projects);
  const projectGroups = useSettingsStore((state) => state.projectGroups);
  const presets = useSettingsStore((state) => state.presets);
  const sessionsHydrated = useSyncExternalStore(
    (onChange) => useSessionsStore.persist?.onFinishHydration?.(onChange) ?? (() => {}),
    () => useSessionsStore.persist?.hasHydrated?.() ?? true
  );
  const chrome = useSessionsStore(useShallow(selectChatChrome));
  const coworkerIds = useSessionsStore(
    (state) => state.conversations[chrome?.parentId ?? '']?.coworkerIds
  );
  const pluginPresetIds = presetOverlay(chrome?.presetId, (id) =>
    presets.find((preset) => preset.id === id)
  ).pluginPresetIds;
  const memberName = useMemberName(chrome?.displayedParentId ? chrome.agentType : undefined);
  const oauthSnapshot = useOauthCredentialStore((state) => state.snapshot);
  const enabledProviders = useUsableProviders();
  const candidateConversations = useSessionsStore((state) =>
    selectChatCandidateConversations(state.conversations)
  );
  const parentId = chrome?.parentId;
  const parentProjectId = chrome?.parentProjectId;
  const chatCandidates = useMemo(
    () =>
      parentId !== undefined && parentProjectId !== undefined
        ? toChatMentionCandidates(candidateConversations, parentProjectId, parentId)
        : [],
    [candidateConversations, parentId, parentProjectId]
  );
  // 会话显式选择优先；新草稿沿 项目默认 → 分组默认 → 全局默认，不再退化到 providers 第一项。
  const conversationProject = useMemo(
    () => projects.find((entry) => entry.id === chrome?.projectId),
    [chrome?.projectId, projects]
  );
  const parentProject = useMemo(
    () => projects.find((entry) => entry.id === chrome?.parentProjectId),
    [chrome?.parentProjectId, projects]
  );
  const conversationDefaults = useMemo(
    () => scopedDefaultModels(conversationProject, projectGroups),
    [conversationProject, projectGroups]
  );
  const parentDefaults = useMemo(
    () => scopedDefaultModels(parentProject, projectGroups),
    [parentProject, projectGroups]
  );
  const modelResolution = useMemo(
    () =>
      resolveChatModel({
        defaultModel,
        ...conversationDefaults,
        lastProviderId: chrome?.lastProviderId,
        lastModelId: chrome?.lastModelId,
        providers,
        credentials: oauthCredentialContext(oauthSnapshot),
        virtualModels,
      }),
    [
      chrome?.lastModelId,
      chrome?.lastProviderId,
      conversationDefaults,
      defaultModel,
      oauthSnapshot,
      providers,
      virtualModels,
    ]
  );
  const parentModelResolution = useMemo(
    () =>
      resolveChatModel({
        defaultModel,
        ...parentDefaults,
        lastProviderId: chrome?.parentLastProviderId,
        lastModelId: chrome?.parentLastModelId,
        providers,
        credentials: oauthCredentialContext(oauthSnapshot),
        virtualModels,
      }),
    [
      defaultModel,
      oauthSnapshot,
      chrome?.parentLastModelId,
      chrome?.parentLastProviderId,
      parentDefaults,
      providers,
      virtualModels,
    ]
  );
  const parentSelectedModel =
    parentModelResolution.source === 'none'
      ? null
      : {
          providerId: parentModelResolution.providerId,
          modelId: parentModelResolution.modelId,
        };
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
  const routedModelLabel = useSessionsStore((state) =>
    isVirtualRef(modelResolution) && chrome?.id
      ? lastReplyModel(state.conversations[chrome.id]?.messages)
      : undefined
  );
  const hasMessages = useSessionsStore((state) =>
    chrome?.id ? (state.conversations[chrome.id]?.messages.length ?? 0) > 0 : false
  );
  const intentSessionModel = useMemo(
    () =>
      !chrome?.displayedParentId && modelResolution.source !== 'none'
        ? { providerId: modelResolution.providerId, modelId: modelResolution.modelId }
        : undefined,
    [chrome?.displayedParentId, modelResolution]
  );
  const getRecentIntentTurns = useCallback(
    () =>
      chrome?.id
        ? extractRecentIntentTurns(useSessionsStore.getState().conversations[chrome.id])
        : null,
    [chrome?.id]
  );
  const activeAccount = useSessionsStore(
    useShallow((state) =>
      resolveSessionUsageAccount(providers, chrome?.id ? state.conversations[chrome.id] : undefined)
    )
  );
  const modelBlockMessage =
    modelResolution.source !== 'none'
      ? null
      : modelResolution.reason === 'no-usable-model' && modelResolution.unavailableDefault
        ? // 默认模型配了但不可用：点名模型与原因，不悄悄换成别的模型
          unusableDefaultMessage(modelResolution.unavailableDefault, providers, virtualModels, t)
        : modelResolution.reason === 'oauth-credentials-error'
          ? t(
              'Subscription credentials could not be loaded. Choose an API-key model or retry the credential refresh.'
            )
          : modelResolution.reason === 'oauth-credentials-loading' ||
              modelResolution.reason === 'oauth-credentials-unloaded'
            ? t(
                'Subscription credentials are loading. Choose an API-key model or wait, then retry.'
              )
            : enabledProviders.length > 0
              ? t(
                  'Choose a model for this conversation or set a project, group, or global default before sending.'
                )
              : t(
                  'No usable model is available. Configure provider credentials and enable a model first.'
                );

  const project = projects.find((p) => p.id === chrome?.projectId);
  const pickerId = chrome?.id;
  const [localBranch, setLocalBranch] = useState<{ id: string; branch: string }>();
  const [presetSwitch, setPresetSwitch] = useState<{
    conversationId: string;
    presetId: string;
    model?: { providerId: string; modelId: string };
  } | null>(null);
  const handleBranchChange = useCallback(
    (branch: string | undefined) =>
      setLocalBranch(pickerId && branch ? { id: pickerId, branch } : undefined),
    [pickerId]
  );
  const branch =
    chrome?.parentWorktreeBranch ??
    (localBranch?.id === chrome?.parentId ? localBranch?.branch : undefined);
  const skills = useSettingsStore((state) => state.skills);
  const disabledBuiltinSkills = useSettingsStore((state) => state.disabledBuiltinSkills);
  const loadLocalSkills = useSettingsStore((state) => state.loadLocalSkills);
  const planAvailable = useSettingsStore((state) =>
    isBuiltinToolEnabledForProject(
      state.disabledBuiltinTools,
      state.projects,
      chrome?.projectId,
      'plan'
    )
  );
  const [projectSkills, setProjectSkills] = useState<{ name: string; description: string }[]>([]);

  const skillCwd = loadLocalSkills ? (project?.path ?? '') : '';
  const presetId = chrome?.presetId;
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.assets
      .listProjectSkills(skillCwd, presetId)
      .then((listed) => {
        if (!cancelled) setProjectSkills(listed);
      })
      .catch(() => {
        if (!cancelled) setProjectSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [skillCwd, presetId]);

  const chromeCommands = chrome?.commands;
  const persistentModeEnabled = useSettingsStore((s) => s.persistentModeEnabled);
  const persistentChat = useSessionsStore((state) =>
    canUsePersistentMode(chrome?.id ? state.conversations[chrome.id] : undefined)
  );
  const allowPersistent = persistentModeEnabled === true && persistentChat;
  const persistentAvailable = allowPersistent && isPersistentModel(provider, effectiveModelId);
  const alternative =
    allowPersistent && !persistentAvailable
      ? provider?.models.find((model) => isPersistentModel(provider, model.id))
      : undefined;
  const pluginCommands = usePluginSlashCommands();
  const slashCommands = useMemo(() => {
    if (!chromeCommands) return [];
    const goal = {
      name: '/goal',
      description: persistentAvailable
        ? t('Now uses Persistent mode for long-running tasks')
        : t('Set a session goal (/goal <objective> · pause · resume · clear)'),
    };
    const compact = {
      name: '/compact',
      description: t('Compact the context now (/compact [summary focus])'),
    };
    const plan = {
      name: '/plan',
      description: t('Plan mode: research read-only, then approve a plan (/plan [task] · off)'),
    };
    const btw = {
      name: '/btw',
      description: t('Ask a quick question without interrupting the main conversation.'),
    };
    const fromSettings = skills
      .filter((skill) => skill.enabled !== false)
      .map((skill) => ({
        name: `/skill:${skill.name}`,
        description: skill.description,
      }));
    const fromBuiltins = activeBuiltinSkills(
      disabledBuiltinSkills,
      skills.map((skill) => skill.name)
    ).map((skill) => ({
      name: `/skill:${skill.name}`,
      description: skill.description,
    }));
    const fromProject = projectSkills.map((skill) => ({
      name: `/skill:${skill.name}`,
      description: skill.description,
    }));
    // 设置里登记的同名技能优先；项目扫描和会话命令里的副本不再各占一行
    return dedupeSlashCommands([
      ...(project?.kind !== 'secretary' ? [btw] : []),
      ...(persistentAvailable || alternative
        ? [
            {
              name: '/persistent',
              description: alternative
                ? t('Switch to {{model}} for persistent mode', { model: alternative.id })
                : t('Keep working on long-running tasks. You may reach your usage limits sooner.'),
            },
          ]
        : []),
      goal,
      compact,
      ...(planAvailable ? [plan] : []),
      ...fromSettings,
      ...fromBuiltins,
      ...fromProject,
      ...chromeCommands,
      ...pluginCommands,
    ]);
  }, [
    t,
    skills,
    disabledBuiltinSkills,
    projectSkills,
    chromeCommands,
    pluginCommands,
    persistentAvailable,
    alternative,
    planAvailable,
    project?.kind,
  ]);

  const timelineRef = useRef<MessageTimelineHandle>(null);
  const planning =
    !chrome?.displayedParentId &&
    ['planning', 'awaiting_review'].includes(planPhase(chrome?.planState));
  const running = chrome?.status === 'running';
  const busy = chrome?.busy === true;
  const toolCwd = chatWorkspacePath(chrome, project);

  const activateParent = useCallback(() => {
    if (
      chrome &&
      !chrome.parentStarted &&
      chrome.parentSessionFile &&
      !chrome.parentWorktreeMissing &&
      chrome.parentStatus !== 'failed'
    ) {
      void useSessionsStore.getState().resumeConversation(chrome.parentId);
    }
  }, [chrome]);

  useEffect(() => {
    const error = chrome?.compactionError;
    if (!error || !chrome) return;
    addToast({ type: 'error', title: t('Compaction failed'), description: error });
    useSessionsStore.getState().clearCompactionError(chrome.id);
  }, [chrome, t]);

  const emptyState = selectEmptyChatState(chrome, sessionsHydrated);
  if (!chrome) {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        {...(emptyState === 'hydrating' ? { 'data-timeline-loading': '' } : {})}
      >
        {shellChrome && <ChromeRow data-enso="title-bar" />}
        {emptyState === 'empty' && (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 text-center">
            <p className="text-lg font-medium">EnsoCode</p>
            <p className="text-sm text-muted-foreground">
              {t('Create or select a project to start a conversation')}
            </p>
          </div>
        )}
      </div>
    );
  }

  const locked = Boolean(chrome.rewinding || chrome.restoringFiles);
  // 助手代审中的请求没在等用户：不切重定向文案，发送照旧排队
  const awaitingApprovals = (chrome.pendingApprovals ?? []).filter(
    (item) => item.phase !== 'reviewing'
  );
  const awaitingApproval = awaitingApprovals.length > 0;

  const upstreamWaitLabel = ({ kind, at }: GoalUpstreamRetry) =>
    kind === 'quota'
      ? t('Quota exhausted · next {{time}}', { time: formatRetryClock(at) })
      : t('Waiting for upstream recovery · next {{time}}', { time: formatRetryClock(at) });

  const activatePersistent = () => {
    if (persistentAvailable) {
      useSessionsStore.getState().setThinking(chrome.id, 'persistent');
      return;
    }
    addToast({
      type: 'error',
      title: t('Persistent mode is unavailable in this chat.'),
      actions: alternative
        ? [
            {
              label: t('Switch to {{model}} for persistent mode', { model: alternative.id }),
              onClick: () => {
                const sessions = useSessionsStore.getState();
                const live = sessions.conversations[chrome.id];
                if (
                  !useSettingsStore.getState().persistentModeEnabled ||
                  !canUsePersistentMode(live) ||
                  (live.lastProviderId && live.lastProviderId !== selectedProviderId)
                )
                  return;
                sessions.setModel(chrome.id, selectedProviderId, alternative.id);
                sessions.setThinking(chrome.id, 'persistent');
              },
            },
          ]
        : undefined,
    });
  };
  const submitComposer = (payload: ComposerPayload, redirect = false): boolean => {
    if (!payload.recipient && !project) return false;
    const persistent = PERSISTENT_RE.exec(payload.text.trim());
    if (persistent) {
      if (payload.recipient) {
        addToast({ type: 'error', title: t('Persistent mode is unavailable in this chat.') });
        return false;
      }
      if (!persistentAvailable || !persistent[1]) {
        activatePersistent();
        return persistentAvailable;
      }
    }
    // /btw 支线提问快捷入口：不打断主对话，在侧栏打开支线并立即发送
    if (!payload.recipient && !chrome.displayedParentId && project?.kind !== 'secretary') {
      const btwCmd = detectBtwCommand(payload.text);
      if (btwCmd) {
        const parent = useSessionsStore.getState().conversations[chrome.id];
        const parentHasHistory = Boolean(
          parent && (parent.messages.length > 0 || parent.sessionFile)
        );
        if (!parentHasHistory) {
          addToast({
            type: 'warning',
            title: t('Send a message in the main conversation first to ask a side question'),
          });
          return false;
        }
        if (!selectedProviderId || !effectiveModelId) {
          if (modelBlockMessage) addToast({ type: 'error', title: modelBlockMessage });
          return false;
        }
        const sessionId = openSideQuestionTab(chrome.id, undefined, {
          title: t('Side Question'),
        });
        if (btwCmd.question || payload.images.length > 0) {
          void useSessionsStore
            .getState()
            .startSideQuestion(chrome.id, {
              sessionId,
              question: btwCmd.question,
              images: payload.images,
              providerId: selectedProviderId,
              modelId: effectiveModelId,
            })
            .then((res) => {
              if (!res.ok) {
                closeSideQuestionTab(chrome.id, sessionId);
                addToast({
                  type: 'error',
                  title: t('Failed to start side question'),
                  description: res.error,
                });
              }
            });
        }
        return true;
      }
    }
    // 不会发给 worker 的用法错误要在 Composer 清空草稿之前拒绝
    const usage = payload.recipient ? null : commandUsageError(payload.text);
    if (usage) {
      addToast({ type: 'error', title: t('Message not sent'), description: t(usage) });
      return false;
    }
    if (
      !payload.recipient &&
      !chrome.displayedParentId &&
      (!selectedProviderId || !effectiveModelId)
    ) {
      // 没有可用模型就明确报错，不悄悄改用别的模型
      if (modelBlockMessage) addToast({ type: 'error', title: modelBlockMessage });
      return false;
    }
    // 秘书会话里用户点名的会话先授权（独立 IPC，不改提示词）；失败不阻断发送
    if (project?.kind === 'secretary' && !payload.recipient) {
      const named = payload.mentions
        .filter((mention) => mention.kind === 'chat')
        .map((mention) => mention.id);
      if (named.length > 0) {
        void window.electronAPI.secretary
          .referenceConversations(chrome.id, named)
          .catch(() => undefined);
      }
    }
    routeComposerPayload(payload, {
      dispatchAgent: (typeKey, task) => {
        void useSessionsStore.getState().dispatchAgent(typeKey, task, parentSelectedModel);
      },
      sendCoding: (text, images) => {
        if (!project) return;
        // 发送后强制回到跟随（ref-chat-b 的 post-submit scroll）
        timelineRef.current?.scrollToBottom();
        // 审批恰好已处理完等情况返回 false：消息照常发送，不丢
        if (
          redirect &&
          !persistent &&
          !(persistentAvailable && GOAL_RE.test(text.trim())) &&
          useSessionsStore.getState().redirectApproval(chrome.id, text, images)
        )
          return;
        void useSessionsStore.getState().send(
          text,
          {
            providerId: selectedProviderId,
            modelId: effectiveModelId,
            cwd: project.path,
          },
          images
        );
      },
    });
    return true;
  };

  const statusDot = (
    <StatusDot
      status={chrome.spawning ? 'running' : chrome.status}
      pendingAskCount={userAskCount(chrome.pendingAsks)}
      hasRunningChild={chrome.id === chrome.parentId && chrome.parentHasRunningChild}
      queued={chrome.queued}
      queuePosition={chrome.queuePosition}
      queueFailed={chrome.queueFailed}
      conversationId={chrome.id}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <WorktreeMissingDialog conversationId={chrome.parentId} />
      <ConfirmDialog
        open={presetSwitch?.conversationId === chrome.id}
        onOpenChange={(open) => {
          if (!open) setPresetSwitch(null);
        }}
        title={t('Switch preset?')}
        description={t(
          'Switching preset changes the system prompt and tools. Prompt cache will miss, and the next turn will be billed for the full context.'
        )}
        confirmLabel={t('Switch preset')}
        onConfirm={() => {
          if (presetSwitch?.conversationId !== chrome.id) return;
          useSessionsStore.getState().setPreset(chrome.id, presetSwitch.presetId);
          if (presetSwitch.model) {
            useSessionsStore
              .getState()
              .setModel(chrome.id, presetSwitch.model.providerId, presetSwitch.model.modelId);
          }
        }}
      />
      <CoworkerTabs
        parentId={chrome.parentId}
        displayedId={chrome.id}
        trailing={
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            {!isMobile && (
              <button
                type="button"
                data-enso="reveal-in-sidebar"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                onClick={() => requestSidebarReveal(chrome.parentId)}
                title={t('Locate in sidebar')}
                aria-label={t('Locate in sidebar')}
              >
                <LocateFixed className="size-4" />
              </button>
            )}
            <SecretaryReturnButton conversationId={chrome.parentId} />
            <SecretaryTakeoverControl conversationId={chrome.parentId} />
            <SecretaryTransferControl conversationId={chrome.parentId} />
            <ChildRunsButton parentId={chrome.parentId} coworkerIds={coworkerIds ?? []} />
            {project ? (
              <WorkspaceBadge
                project={project}
                conversationId={chrome.parentId}
                path={toolCwd ?? project.path}
                branch={branch}
                openDisabled={chrome.parentWorktreeMissing}
              >
                {statusDot}
              </WorkspaceBadge>
            ) : (
              <div className="flex min-w-0 shrink-0 items-center">{statusDot}</div>
            )}
          </div>
        }
      />
      <ChatSessionTimeline
        conversationId={chrome.id}
        cwd={toolCwd}
        emptyTitle={project ? projectDisplayName(project) : 'EnsoCode'}
        onSuggestion={project ? pickSuggestion : undefined}
        timelineRef={timelineRef}
        quotable
        canSideQuestion={!chrome.displayedParentId}
      />

      {/* 输入框常驻：时间线留底后，空间不够只压卡片摞，卡片摞内部滚动 */}
      <div className="@container flex min-h-0 flex-col pt-1">
        <div data-ui-slot="composer-dock" className={`${CHAT_COL} flex min-h-0 flex-col`}>
          {project &&
            project.kind !== 'ssh' &&
            project.kind !== 'scratch' &&
            project.kind !== 'secretary' &&
            !chrome.displayedParentId && (
              <ProjectCodeTrustBar
                key={`${project.id}:${chrome.id}`}
                projectId={project.id}
                conversationId={chrome.id}
              />
            )}
          {chrome.retry && (
            <RetryBar
              retry={chrome.retry}
              onCancel={() => void window.electronAPI.agent.abortRetry(chrome.id)}
            />
          )}
          {/* 普通会话在等配额 / 限流恢复：复用重试条，说明等到几点、因为什么，并能取消 */}
          {!chrome.retry && chrome.upstreamRetry && (
            <RetryBar
              retry={{
                attempt: chrome.upstreamRetry.attempt,
                maxAttempts: 0,
                at: chrome.upstreamRetry.at,
                delayMs: 0,
                error: `${upstreamWaitLabel(chrome.upstreamRetry)} — ${chrome.upstreamRetry.lastError}`,
              }}
              onCancel={() => void useSessionsStore.getState().cancelUpstreamWait(chrome.id)}
            />
          )}
          {(chrome.rewinding || chrome.restoringFiles) && (
            <div
              role="status"
              className="mb-1 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-muted-foreground text-xs select-text"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span>
                {chrome.restoringFiles && !chrome.rewinding
                  ? t('Restoring files…')
                  : chrome.restoringFiles
                    ? t('Rewinding conversation and files…')
                    : t('Rewinding…')}
              </span>
            </div>
          )}
          <MarkdownLinkContext.Provider
            value={{
              conversationId: chrome.id,
              projectId: chrome.projectId,
              ...(toolCwd ? { cwd: toolCwd } : {}),
            }}
          >
            <TaskBar
              key={chrome.id}
              sessionId={chrome.id}
              tasks={chrome.backgroundTasks ?? []}
              subagents={chrome.subagents ?? []}
            />
          </MarkdownLinkContext.Provider>
          <div
            data-enso="composer-stack"
            className="flex min-h-0 flex-col overflow-x-hidden overflow-y-auto overscroll-contain select-text"
          >
            <ApprovalBar
              approvals={chrome.pendingApprovals ?? []}
              allowSession={chrome.childLockedProfileId === undefined}
              onRespond={(requestId, decision) =>
                void window.electronAPI.agent.respondApproval(chrome.id, requestId, decision)
              }
            />
            <ElevationBar />
            <AskBar
              asks={chrome.pendingAsks ?? []}
              onAnswer={(requestId, answer) =>
                void window.electronAPI.agent.respondAsk(chrome.id, requestId, answer)
              }
            />
            {!chrome.displayedParentId && (
              <PlanBar
                conversationId={chrome.id}
                planState={chrome.planState}
                approvalMode={chrome.approvalMode ?? 'full'}
              />
            )}
            <MessageQueue conversationId={chrome.id} queued={chrome.queuedMessages ?? []} />
            {chrome.goal ? (
              <GoalBar
                conversationId={chrome.id}
                goal={chrome.goal}
                sessionStatus={chrome.spawning ? 'running' : chrome.status}
              />
            ) : (
              !chrome.displayedParentId && (
                <ReminderBar
                  conversationId={chrome.id}
                  sessionStatus={chrome.spawning ? 'running' : chrome.status}
                />
              )
            )}
            <TodoBar key={chrome.id} conversationId={chrome.id} />
            {!chrome.displayedParentId && modelBlockMessage && (
              <div
                role="status"
                className="rounded-md border border-dashed px-3 py-2 text-muted-foreground text-xs"
              >
                {modelBlockMessage}
              </div>
            )}
          </div>
          <Composer
            mentionConversationId={project ? chrome.parentId : undefined}
            chatCandidates={chatCandidates}
            commands={slashCommands}
            onPersistent={activatePersistent}
            running={running}
            busy={busy}
            locked={locked}
            awaitingApproval={awaitingApproval}
            hideBuiltinImageButton={!chrome.displayedParentId}
            focusKey={chrome.id}
            pluginPresetIds={pluginPresetIds}
            planMode={planning}
            savePastedText={
              project?.kind === 'ssh'
                ? undefined
                : (text) =>
                    window.electronAPI.files.savePastedText({ conversationId: chrome.id, text })
            }
            placeholder={planning ? t('Describe the task — a plan comes first') : undefined}
            injectedDraft={chrome.draftText}
            injectedImages={chrome.draftImages}
            injectedDraftAppend={chrome.draftAppend}
            onDraftConsumed={() => useSessionsStore.getState().clearDraft(chrome.id)}
            queuedCount={chrome.queuedMessages?.length ?? 0}
            onSteerQueued={() => useSessionsStore.getState().steerQueued(chrome.id)}
            getSentHistory={() => sentHistory(useSessionsStore.getState().conversations[chrome.id])}
            intentConversationId={!chrome.displayedParentId ? chrome.id : undefined}
            intentSessionModel={intentSessionModel}
            getRecentTurns={!chrome.displayedParentId ? getRecentIntentTurns : undefined}
            hasConversationTurns={!chrome.displayedParentId ? hasMessages : false}
            toolbar={
              <>
                {!chrome.displayedParentId && (
                  <ComposerToolbarItems
                    items={{
                      preset: (
                        <PresetPicker
                          presetId={chrome.presetId ?? 'default'}
                          onSelect={(presetId, model) => {
                            const apply = () => {
                              useSessionsStore.getState().setPreset(chrome.id, presetId);
                              if (model) {
                                useSessionsStore
                                  .getState()
                                  .setModel(chrome.id, model.providerId, model.modelId);
                              }
                            };
                            if (presetId === (chrome.presetId ?? 'default')) return;
                            if (!hasMessages && !chrome.sessionFile) {
                              apply();
                              return;
                            }
                            setPresetSwitch({ conversationId: chrome.id, presetId, model });
                          }}
                        />
                      ),
                      worktree: (
                        <WorktreePicker
                          conversationId={chrome.id}
                          onBranchChange={handleBranchChange}
                        />
                      ),
                      'plan-mode':
                        planAvailable || chrome.planState?.active ? (
                          <PlanModeToggle
                            active={chrome.planState?.active ?? false}
                            onToggle={(active) =>
                              useSessionsStore.getState().setPlanMode(chrome.id, active)
                            }
                          />
                        ) : null,
                      'approval-mode': (
                        <ApprovalModePicker
                          mode={chrome.approvalMode ?? 'full'}
                          autoReject={chrome.autoRejectApprovals === true}
                          onSelect={(mode) =>
                            useSessionsStore.getState().setApprovalMode(chrome.id, mode)
                          }
                          onToggleAutoReject={(value) =>
                            useSessionsStore.getState().setAutoRejectApprovals(chrome.id, value)
                          }
                        />
                      ),
                      model: (
                        <ModelPicker
                          listenHotkey
                          refreshAllModels
                          recordRecent
                          compact={isMobile}
                          providers={enabledProviders}
                          virtualModels={virtualModels}
                          routedModelLabel={routedModelLabel}
                          activeAccount={activeAccount}
                          providerId={selectedProviderId}
                          modelId={effectiveModelId}
                          reasoningEnabled={chrome.reasoningEnabled ?? false}
                          allowAutoThinking
                          allowPersistentThinking={allowPersistent}
                          thinkingLevel={chrome.thinkingLevel ?? 'medium'}
                          resolvedThinkingLevel={chrome.resolvedThinkingLevel}
                          onSelect={(pid, mid) =>
                            useSessionsStore.getState().setModel(chrome.id, pid, mid)
                          }
                          onReasoningChange={(enabled) =>
                            useSessionsStore.getState().setReasoning(chrome.id, enabled)
                          }
                          onThinkingChange={(level) =>
                            useSessionsStore.getState().setThinking(chrome.id, level)
                          }
                          onThinkingNormalize={(level) =>
                            useSessionsStore
                              .getState()
                              .setThinking(chrome.id, level, chrome.thinkingLevel !== 'persistent')
                          }
                        />
                      ),
                      'add-image': <ComposerImageButton disabled={locked} />,
                    }}
                  />
                )}
                {chrome.displayedParentId && (
                  <span className="text-[11px] text-muted-foreground">
                    {memberName ??
                      (chrome.agentType
                        ? agentTypeDisplayName(chrome.agentType, customAgentTypes)
                        : 'coworker')}
                    {chrome.lastModelId
                      ? ` · ${modelDisplayName(virtualModels, chrome.lastModelId)}`
                      : ''}
                  </span>
                )}
              </>
            }
            onActivate={activateParent}
            approvalPromptKey={awaitingApprovals.at(-1)?.requestId}
            onSend={(payload) => submitComposer(payload)}
            onRedirectApproval={(payload) => submitComposer(payload, true)}
            onAbort={() => void useSessionsStore.getState().abort()}
          />
          <StatsLine conversationId={chrome.id} cwd={toolCwd} />
        </div>
      </div>
    </div>
  );
}

function StatusDot({
  status,
  pendingAskCount = 0,
  hasRunningChild = false,
  queued = false,
  queuePosition,
  queueFailed,
  conversationId,
}: {
  status: string;
  pendingAskCount?: number;
  hasRunningChild?: boolean;
  queued?: boolean;
  queuePosition?: number;
  queueFailed?: string;
  conversationId?: string;
}) {
  const { t } = useI18n();
  const { reminder: pendingReminder, now } = usePendingReminder(
    conversationId,
    status !== 'running' && !hasRunningChild && !queued
  );
  const tone = queueFailed
    ? 'failed'
    : conversationDotTone({
        status,
        pendingAskCount,
        hasRunningChild,
        queued,
        hasPendingReminder: pendingReminder !== undefined,
      });
  const title = queueFailed
    ? queueFailed
    : queued
      ? t('Queued · #{{n}}, starts automatically when a slot opens', {
          n: queuePosition ?? 1,
        })
      : pendingReminder
        ? formatReminderTooltip(pendingReminder, now, t)
        : status;
  return <ConversationStatusIndicator tone={tone} title={title} conversationId={conversationId} />;
}
