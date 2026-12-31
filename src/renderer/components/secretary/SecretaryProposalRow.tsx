import { projectDisplayName } from '@shared/projectName';
import type { CleanupItem, ProposalStatus, SecretaryProposal } from '@shared/types/secretary';
import { ChevronRight } from 'lucide-react';
import * as React from 'react';
import { lazy, Suspense, useEffect } from 'react';
import { EnsoCard, EnsoDisclosure, type EnsoStatusTone } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { modelLabel } from '@/lib/modelLabel';
import { cn } from '@/lib/utils';
import { useSecretaryStore } from '@/stores/secretary';
import { useSettingsStore } from '@/stores/settings';
import { draftFromProfile } from './profileFormState';
import { DependencyNote } from './SecretaryDependencyLinks';
import { SecretaryProfileForm } from './SecretaryProfileForm';

const ProposalDiff = lazy(() =>
  import('./ProposalDiff').then((m) => ({ default: m.ProposalDiff }))
);

/** 会产出待确认提案的工具：派活两个，加上秘书提交的配置草案 */
const PROPOSAL_TOOLS = new Set([
  'session_create',
  'todo_item_dispatch',
  'secretary_profile_propose',
  'skill_propose',
  'tool_propose',
  'session_takeover_propose',
  'cleanup_apply',
  'project_open',
  'project_create',
  'project_clone',
]);

/**
 * 工具结果里的待确认提案 id。只有派活工具真的走了确认才返回，
 * 已建成的结果与报错仍按普通工具行渲染。
 */
export function secretaryProposalId(item: {
  name: string;
  output: string | null;
  state: string;
}): string | null {
  if (!PROPOSAL_TOOLS.has(item.name)) return null;
  if (item.state === 'running' || item.state === 'error') return null;
  if (!item.output) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.output);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  return record.status === 'awaiting_confirmation' && typeof record.proposalId === 'string'
    ? record.proposalId
    : null;
}

const STATUS_LABELS: Record<ProposalStatus, string> = {
  pending: 'Waiting for your confirmation',
  executing: 'Creating the session…',
  succeeded: 'Session created',
  failed: 'Failed',
  rejected: 'Rejected',
  expired: 'Expired',
};

const PROFILE_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Saving the profile…',
  succeeded: 'Profile saved',
};

function proposalAccentTone(status: ProposalStatus, prominent?: boolean): EnsoStatusTone {
  if (status === 'executing') return 'running';
  if (status === 'succeeded') return 'ok';
  if (status === 'failed' || status === 'rejected') return 'error';
  if (status === 'expired') return 'neutral';
  return prominent ? 'warning' : 'pending';
}

/** 2B Compact Rail Craft 决策卡外壳：左侧 2px 语义色条 + 统一圆角与内边距 */
function ProposalCardShell({
  status,
  kind,
  prominent,
  className,
  children,
}: {
  status: ProposalStatus;
  kind?: string;
  prominent?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <EnsoCard
      variant="rail"
      accent={proposalAccentTone(status, prominent)}
      data-enso="secretary-proposal"
      data-kind={kind}
      className={cn('mb-1.5 w-full py-2.5 pr-3 pl-4', prominent && 'border-warning/45', className)}
    >
      {children}
    </EnsoCard>
  );
}

/** 卡片标题：用户/秘书给的标题优先，否则取首句 */
function dispatchTitle(proposal: Extract<SecretaryProposal, { kind: 'dispatch' }>): string {
  return proposal.draft.title?.trim() || proposal.draft.prompt.split('\n')[0]?.trim() || '';
}

export function SecretaryProposalRow({
  proposalId,
  prominent,
}: {
  proposalId: string;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const [promptOpen, setPromptOpen] = React.useState(false);
  const proposal = useSecretaryStore((state) => state.secretary.proposals[proposalId]);
  // 提案属于哪个秘书会话就可能不在「当前看着的」秘书状态里：从全部秘书的状态里兜底
  const fallback = useSecretaryStore((state) =>
    proposal
      ? undefined
      : Object.values(state.states ?? {}).find((entry) => entry.proposals[proposalId])?.proposals[
          proposalId
        ]
  );
  const resolving = useSecretaryStore((state) => state.resolving[proposalId] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const projects = useSettingsStore((state) => state.projects);
  const providers = useSettingsStore((state) => state.providers) ?? [];
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const shown = proposal ?? fallback;

  // 提案不在任何秘书的状态里：远程丢过一次推送就会这样。按需重拉，卡片不能一直停在占位行（没有确认按钮）
  useEffect(() => {
    if (!shown) void useSecretaryStore.getState().ensureProposal?.(proposalId);
  }, [shown, proposalId]);

  // 状态推送还没到时只占位：卡片不能把这一行吞掉
  if (!shown) {
    return (
      <ProposalCardShell
        status="pending"
        prominent={prominent}
        className="text-[11px] text-muted-foreground"
      >
        {t('Waiting for your confirmation')}
      </ProposalCardShell>
    );
  }
  const card = shown;
  if (card.kind === 'profile') return <ProfileProposalCard proposal={card} prominent={prominent} />;
  if (card.kind === 'skill') return <SkillProposalCard proposal={card} prominent={prominent} />;
  if (card.kind === 'tool') return <ToolProposalCard proposal={card} prominent={prominent} />;
  if (card.kind === 'takeover')
    return <TakeoverProposalCard proposal={card} prominent={prominent} />;
  if (card.kind === 'cleanup') return <CleanupProposalCard proposal={card} prominent={prominent} />;
  if (card.kind === 'project') return <ProjectProposalCard proposal={card} prominent={prominent} />;

  const project = projects.find((entry) => entry.id === card.draft.projectId);
  const failed = card.status === 'failed';
  const model = modelLabel(providers, card.draft.model, virtualModels);
  const title = dispatchTitle(card);
  const fullPrompt = card.draft.prompt.trim();
  const hasMorePrompt = fullPrompt.length > 0 && fullPrompt !== title;

  return (
    <ProposalCardShell status={card.status} prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Dispatch')}
        </span>
        {project && (
          <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
            {projectDisplayName(project)}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
          {card.draft.worktree ? t('Isolated worktree') : t('Project checkout')}
        </span>
      </div>
      {(card.draft.branch || card.draft.baseRef || model) && (
        <div
          data-enso="secretary-proposal-base"
          className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground"
        >
          {card.draft.branch && <span>{card.draft.branch}</span>}
          {card.draft.baseRef && <span>{t('from {{ref}}', { ref: card.draft.baseRef })}</span>}
          {model && (
            <span data-enso="secretary-proposal-model">{t('Model: {{model}}', { model })}</span>
          )}
        </div>
      )}
      {card.draft.after && card.draft.after.length > 0 && (
        <DependencyNote
          template="After {{ids}}"
          ids={card.draft.after}
          className="mt-1 block text-[11px] text-muted-foreground"
        />
      )}
      {hasMorePrompt && (
        <div className="mt-1">
          <button
            type="button"
            data-enso="secretary-proposal-prompt-toggle"
            aria-expanded={promptOpen}
            onClick={() => setPromptOpen((prev) => !prev)}
            className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            {promptOpen ? t('Collapse') : t('Show the content')}
          </button>
          <EnsoDisclosure open={promptOpen}>
            <pre
              data-enso="secretary-proposal-prompt"
              className="mt-1 max-h-48 overflow-auto rounded border border-border/60 bg-background/40 px-2 py-1.5 whitespace-pre-wrap text-[11.5px] text-muted-foreground"
            >
              {fullPrompt}
            </pre>
          </EnsoDisclosure>
        </div>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(STATUS_LABELS[card.status])}
          {failed && card.error ? ` · ${card.error}` : ''}
        </span>
        {card.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(card.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Confirm dispatch')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(card.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}

const PROJECT_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Preparing the project…',
  succeeded: 'Project ready',
};

const PROJECT_ACTION_LABELS = {
  open: 'Open an existing directory',
  create: 'Create a project',
  clone: 'Clone a repository',
} as const;

/** 项目确认卡：打开、新建或克隆。路径在提案时已经算好，确认后才写盘 */
function ProjectProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'project' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const draft = proposal.draft;
  const failed = proposal.status === 'failed';

  return (
    <ProposalCardShell status={proposal.status} kind="project" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Project')}
        </span>
        <span className="min-w-0 flex-1 truncate">{t(PROJECT_ACTION_LABELS[draft.action])}</span>
      </div>
      <p className="mt-1 truncate font-mono text-[11px] text-foreground" title={draft.path}>
        {draft.path}
      </p>
      {draft.action === 'clone' && (
        <p
          className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
          title={draft.url}
        >
          {draft.url}
        </p>
      )}
      {draft.action === 'create' && (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {t(draft.gitInit ? 'Initialize a git repository' : 'Do not initialize git')}
        </p>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(PROJECT_STATUS_LABELS[proposal.status])}
          {failed && proposal.error ? ` · ${proposal.error}` : ''}
        </span>
        {proposal.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-enso="secretary-project-confirm"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Confirm project')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}

/**
 * 配置草案卡片：秘书只能提案，用户点确认后 Main 才写入。
 * 「就地修改」复用三步表单，确认时把改过的整份草案交给 Main。
 */
function ProfileProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'profile' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const [editing, setEditing] = React.useState(false);
  const draft = proposal.draft;
  const failed = proposal.status === 'failed';
  const initialDraft = React.useMemo(
    () => ({ ...draftFromProfile(null, t('Secretary')), ...draft }),
    [draft, t]
  );

  return (
    <ProposalCardShell status={proposal.status} kind="profile" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Profile')}
        </span>
        <span className="min-w-0 flex-1 truncate">{draft.name ?? t('Secretary')}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
        <span>{t('Up to {{n}} at a time', { n: draft.maxRunningDispatches ?? 3 })}</span>
        <span aria-hidden>·</span>
        <span>{t(draft.patrolEnabled === false ? 'Patrol off' : 'Patrol on')}</span>
        <span>
          {t(draft.cleanupSkipConfirm ? 'Cleanup without confirmation' : 'Cleanup asks first')}
        </span>
        {'defaultProjectDir' in draft && (
          <span className="min-w-0 truncate" title={draft.defaultProjectDir ?? t('Not set')}>
            {t('Default project location')}: {draft.defaultProjectDir ?? t('Not set')}
          </span>
        )}
      </div>
      {editing ? (
        <div className="mt-2 border-t border-border/60 pt-2">
          <SecretaryProfileForm
            initialDraft={initialDraft}
            submitLabel={t('Confirm')}
            busy={resolving}
            onSubmit={(next) => {
              setEditing(false);
              void resolveProposal(proposal.id, 'confirm', undefined, next);
            }}
            onCancel={() => setEditing(false)}
          />
        </div>
      ) : (
        <div className="mt-1.5 flex items-center gap-1.5">
          <span
            className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}
          >
            {t(PROFILE_STATUS_LABELS[proposal.status])}
            {failed && proposal.error ? ` · ${proposal.error}` : ''}
          </span>
          {proposal.status === 'pending' && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={resolving}
                onClick={() => void resolveProposal(proposal.id, 'confirm')}
                className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {t('Confirm')}
              </button>
              <button
                type="button"
                disabled={resolving}
                onClick={() => void resolveProposal(proposal.id, 'reject')}
                className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                {t('Reject')}
              </button>
              <button
                type="button"
                data-enso="secretary-proposal-edit"
                disabled={resolving}
                onClick={() => setEditing(true)}
                className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                {t('Edit here')}
              </button>
            </span>
          )}
        </div>
      )}
    </ProposalCardShell>
  );
}

const SKILL_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Saving the skill…',
  succeeded: 'Skill saved',
};

const TOOL_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Saving the tool…',
  succeeded: 'Tool saved',
};

const TAKEOVER_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Handing it over…',
  succeeded: 'Handed over to the secretary',
};

/** 接管申请卡片：用户点同意后秘书才能给这个会话发消息、停止它；之后可在会话里或设置页收回 */
function TakeoverProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'takeover' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const projects = useSettingsStore((state) => state.projects);
  const project = projects.find((entry) => entry.id === proposal.draft.projectId);
  const failed = proposal.status === 'failed';

  return (
    <ProposalCardShell status={proposal.status} kind="takeover" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Take over')}
        </span>
        {project && (
          <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
            {projectDisplayName(project)}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{proposal.draft.title ?? t('Unnamed')}</span>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">
        {t('The secretary asks to manage this session: it may message and stop it like its own.')}
        {proposal.draft.reason ? ` ${proposal.draft.reason}` : ''}
      </p>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(TAKEOVER_STATUS_LABELS[proposal.status])}
          {failed && proposal.error ? ` · ${proposal.error}` : ''}
        </span>
        {proposal.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Allow takeover')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}

/**
 * 同名更新卡的「查看改动」：和 edit 工具一样的 diff。待确认时默认展开，
 * 确认或拒绝后折起，旧版本随提案留存，随时能点开回看。
 */
function ProposalChanges({
  proposal,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'skill' | 'tool' }>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(proposal.status === 'pending');
  if (!proposal.previous) return null;
  return (
    <div
      data-enso="secretary-proposal-diff"
      className="mt-1.5 min-w-0 overflow-hidden rounded border border-border/60 bg-background/40"
    >
      <button
        type="button"
        data-enso="secretary-proposal-diff-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-1 px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight className={cn('h-3 w-3 shrink-0', open && 'rotate-90')} />
        {t('Show the changes')}
      </button>
      {open && (
        <Suspense
          fallback={
            <div className="border-t border-border/60 px-3 py-2 text-xs text-muted-foreground">
              {t('Loading diff…')}
            </div>
          }
        >
          <ProposalDiff proposal={proposal} />
        </Suspense>
      )}
    </div>
  );
}

/** 工具草案卡片：同名更新先给改动 diff，参数结构与完整代码仍可折叠查看 */
function ToolProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'tool' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const draft = proposal.draft;
  const failed = proposal.status === 'failed';

  return (
    <ProposalCardShell status={proposal.status} kind="tool" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Tool')}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono">{draft.name}</span>
        <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
          {draft.runtime === 'python' ? 'Python' : 'Node'}
        </span>
        <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
          {draft.readOnly ? t('Read-only') : t('Asks every call')}
        </span>
        <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
          {proposal.previous ? t('Update') : t('New')}
        </span>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">{draft.description}</p>
      <ProposalChanges proposal={proposal} />
      <details className="mt-1.5 rounded border border-border/60 bg-background/40 px-2 py-1">
        <summary className="cursor-pointer text-[11px] text-muted-foreground">
          {t('Show the arguments')}
        </summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap text-[11px]">
          {JSON.stringify(draft.parameters, null, 2)}
        </pre>
      </details>
      <details className="mt-1 rounded border border-border/60 bg-background/40 px-2 py-1">
        <summary className="cursor-pointer text-[11px] text-muted-foreground">
          {t('Show the code')}
        </summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre font-mono text-[11px]">
          {draft.code}
        </pre>
      </details>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(TOOL_STATUS_LABELS[proposal.status])}
          {failed && proposal.error ? ` · ${proposal.error}` : ''}
        </span>
        {proposal.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Confirm')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}

/** skill 草案卡片：同名更新先给 SKILL.md 的改动 diff，完整新正文仍可折叠查看 */
function SkillProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'skill' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const draft = proposal.draft;
  const failed = proposal.status === 'failed';

  return (
    <ProposalCardShell status={proposal.status} kind="skill" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Skill')}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono">{draft.name}</span>
        <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
          {proposal.previous ? t('Update') : t('New')}
        </span>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">{draft.description}</p>
      <ProposalChanges proposal={proposal} />
      <details className="mt-1.5 rounded border border-border/60 bg-background/40 px-2 py-1">
        <summary className="cursor-pointer text-[11px] text-muted-foreground">
          {t('Show the content')}
        </summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap text-[11px]">
          {draft.body}
        </pre>
      </details>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(SKILL_STATUS_LABELS[proposal.status])}
          {failed && proposal.error ? ` · ${proposal.error}` : ''}
        </span>
        {proposal.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Confirm')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}

const CLEANUP_STATUS_LABELS: Record<ProposalStatus, string> = {
  ...STATUS_LABELS,
  executing: 'Cleaning up…',
  succeeded: 'Cleanup done',
};

const CLEANUP_KIND_LABELS: Record<CleanupItem['kind'], string> = {
  branch: 'Branch',
  worktree: 'Worktree',
  session: 'Session',
};

const CLEANUP_BLOCKED_LABELS: Record<string, string> = {
  'not-merged': 'Not merged yet',
  'current-branch': 'Currently checked out',
  'used-by-worktree': 'Used by a worktree',
  'detached-head': 'Detached HEAD',
  'uncommitted-changes': 'Has uncommitted changes',
};

function cleanupSize(bytes: number | undefined): string | null {
  if (bytes === undefined) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** 确认卡最多列这么多条：几十行会把卡片撑得没法看，数量摘要才是重点 */
const CLEANUP_CARD_ITEMS = 5;

/**
 * 清理确认卡：数量摘要 + 前几条，用户点确认才执行。
 * 每行带已合入与占用空间，别让人凭记忆点按钮；剩下的条数用一行说明。
 */
function CleanupProposalCard({
  proposal,
  prominent,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'cleanup' }>;
  prominent?: boolean;
}) {
  const { t } = useI18n();
  const resolving = useSecretaryStore((state) => state.resolving[proposal.id] === true);
  const resolveProposal = useSecretaryStore((state) => state.resolveProposal);
  const items = proposal.draft.items;
  const shown = items.slice(0, CLEANUP_CARD_ITEMS);
  const rest = items.length - shown.length;
  const failed = proposal.status === 'failed';
  const counts = items.reduce<Record<string, number>>((acc, item) => {
    acc[item.kind] = (acc[item.kind] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <ProposalCardShell status={proposal.status} kind="cleanup" prominent={prominent}>
      <div className="flex items-center gap-2 text-xs">
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Clean up')}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {t('{{count}} items', { count: items.length })}
        </span>
        {(['branch', 'worktree', 'session'] as const).map((kind) =>
          counts[kind] ? (
            <span
              key={kind}
              className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground"
            >
              {counts[kind]} {t(CLEANUP_KIND_LABELS[kind])}
            </span>
          ) : null
        )}
      </div>
      <ul data-enso="secretary-cleanup-items" className="mt-1.5 space-y-0.5">
        {shown.map((item) => {
          const size = cleanupSize(item.sizeBytes);
          const detail = [
            item.mergedInto?.length
              ? t('merged into {{refs}}', { refs: item.mergedInto.join(', ') })
              : null,
            size,
            item.blocked ? t(CLEANUP_BLOCKED_LABELS[item.blocked] ?? item.blocked) : null,
          ].filter(Boolean);
          return (
            <li key={item.id} className="flex min-w-0 items-baseline gap-1.5 text-[11px]">
              <span
                data-enso="secretary-cleanup-kind"
                className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground"
              >
                {t(CLEANUP_KIND_LABELS[item.kind])}
              </span>
              <span className="min-w-0 truncate font-mono">{item.name}</span>
              {detail.length > 0 && (
                <span className="min-w-0 truncate text-muted-foreground">{detail.join(' · ')}</span>
              )}
            </li>
          );
        })}
        {rest > 0 && (
          <li data-enso="secretary-cleanup-rest" className="text-[11px] text-muted-foreground">
            {t('and {{count}} more', { count: rest })}
          </li>
        )}
      </ul>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className={cn('text-[11px]', failed ? 'text-destructive' : 'text-muted-foreground')}>
          {t(CLEANUP_STATUS_LABELS[proposal.status])}
          {failed && proposal.error ? ` · ${proposal.error}` : ''}
          {proposal.report ? ` · ${proposal.report}` : ''}
        </span>
        {proposal.status === 'pending' && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-enso="secretary-cleanup-confirm"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'confirm')}
              className="rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {t('Confirm cleanup')}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolveProposal(proposal.id, 'reject')}
              className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('Reject')}
            </button>
          </span>
        )}
      </div>
    </ProposalCardShell>
  );
}
