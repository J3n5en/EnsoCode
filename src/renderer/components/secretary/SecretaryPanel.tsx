import type { SecretaryScheduleView } from '@shared/types/secretary';
import { ArrowLeft, CalendarClock, MessageSquare, Settings, Sparkles, Wrench } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SettingsSection } from '@/components/settings/kit';
import { useI18n } from '@/i18n';
import { openSecretarySettings } from '@/lib/secretarySettingsLink';
import { cn } from '@/lib/utils';
import { secretaryIdOfProject, useSecretaryStore } from '@/stores/secretary';
import { SecretaryAvatar } from './SecretaryAvatar';
import { SecretaryContactPanel } from './SecretaryContactPanel';
import { SecretaryDailyBoard } from './SecretaryDailyBoard';
import { SecretaryMemoryPanel } from './SecretaryMemoryPanel';
import { SecretarySchedulePanel } from './SecretarySchedulePanel';
import { SecretarySkillsPanel } from './SecretarySkillsPanel';
import { SecretaryWorkbench } from './SecretaryWorkbench';
import { secretaryDigest } from './secretaryDigest';
import { SecretarySummary, secretarySectionView } from './secretaryView';

type Tab = 'workbench' | 'daily' | 'memory' | 'schedules' | 'contact' | 'skills';

const TOOL_VIEWS: {
  key: Exclude<Tab, 'workbench' | 'daily'>;
  label: string;
  icon: typeof CalendarClock;
}[] = [
  { key: 'schedules', label: 'Schedules', icon: CalendarClock },
  { key: 'memory', label: 'Memory', icon: Sparkles },
  { key: 'contact', label: 'Contacts', icon: MessageSquare },
  { key: 'skills', label: 'Skills', icon: Wrench },
];

const HEADER_BTN_CLASS =
  'flex h-6 min-w-6 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground';

/** 秘书面板：行 1（身份 + 4 项平铺工具图标 + 设置）+ 行 2（工作台/看板分段切换 + 多秘书范围） */
export function SecretaryPanel({ projectId }: { projectId?: string } = {}) {
  const { t } = useI18n();
  // 面板属于打开它的那个秘书会话，不跟着侧栏当前聚焦的秘书走
  const secretaryId = secretaryIdOfProject(projectId) ?? undefined;
  const secretary = useSecretaryStore((state) =>
    secretaryId
      ? (state.states[secretaryId] ??
        (state.focusedId === secretaryId ? state.secretary : undefined) ??
        state.secretary)
      : state.secretary
  );
  const secretaries = useSecretaryStore((state) => state.secretaries);
  const focusProposal = useSecretaryStore((state) => state.focusProposal);
  const reload = useSecretaryStore((state) => state.reload);
  const [tab, setTab] = useState<Tab>('workbench');
  // 范围按当前面板所属秘书记录：换到别的秘书面板时自动回到该秘书自身
  const [filterState, setFilterState] = useState<{
    owner: string | undefined;
    value: string;
  }>({ owner: secretaryId, value: 'own' });
  const filterId = filterState.owner === secretaryId ? filterState.value : 'own';
  const setFilterId = (value: string) => setFilterState({ owner: secretaryId, value });
  const [schedules, setSchedules] = useState<SecretaryScheduleView[]>([]);
  const loadSchedules = useCallback(() => {
    void window.electronAPI.secretary.listSchedules(secretaryId).then((result) => {
      if (result.ok) setSchedules(result.schedules);
    });
  }, [secretaryId]);
  // 定时由 Main 派生：打开时读一次，之后每次状态推送都重读
  useEffect(() => {
    loadSchedules();
    return window.electronAPI.secretary.onStateChanged(loadSchedules);
  }, [loadSchedules]);
  // 深链或手机按钮要定位某张卡：切回工作台，卡片由工作台滚过去并高亮
  useEffect(() => {
    if (focusProposal) setTab('workbench');
  }, [focusProposal]);

  const completedToday = useMemo(() => {
    const { completed, earlier } = secretaryDigest(secretary.board, Date.now()).today;
    return completed + earlier;
  }, [secretary.board]);

  const view = secretarySectionView(secretary, t);
  if (!view) return <SecretaryPanelPending onReload={() => void reload(secretaryId)} />;

  const activeTool = TOOL_VIEWS.find((entry) => entry.key === tab);
  const dailySecretaryId = filterId !== 'own' && filterId !== 'all' ? filterId : secretaryId;

  return (
    <div data-enso="secretary-panel" className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5">
        <SecretaryAvatar
          name={view.name}
          color={view.color}
          image={view.image}
          needsYou={view.needsYou}
          running={view.running}
          size="sm"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13.5px] font-semibold leading-tight">{view.name}</p>
          <p
            data-enso="secretary-summary"
            className="mt-0.5 flex min-w-0 items-center truncate text-[11.5px] text-muted-foreground"
          >
            <SecretarySummary view={view} />
          </p>
        </div>
        <div data-enso="secretary-panel-tools" className="flex shrink-0 items-center gap-0.5">
          {TOOL_VIEWS.map(({ key, label, icon: Icon }) => {
            const active = tab === key;
            const count = key === 'schedules' ? schedules.length : 0;
            return (
              <button
                key={key}
                type="button"
                data-enso="secretary-panel-tab"
                data-tab={key}
                data-active={active || undefined}
                title={count > 0 ? `${t(label)} (${count})` : t(label)}
                aria-label={t(label)}
                onClick={() => setTab((current) => (current === key ? 'workbench' : key))}
                className={cn(
                  HEADER_BTN_CLASS,
                  count > 0 ? 'gap-0.5 px-1' : 'w-6',
                  active && 'bg-muted text-foreground'
                )}
              >
                <Icon className="size-3.5 shrink-0" />
                {count > 0 && (
                  <span
                    data-enso="secretary-schedules-count"
                    className="text-[10px] leading-none font-medium tabular-nums"
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
          <button
            type="button"
            data-enso="secretary-panel-settings"
            onClick={() => openSecretarySettings(secretaryId)}
            title={t('Secretary settings')}
            aria-label={t('Secretary settings')}
            className={cn(HEADER_BTN_CLASS, 'w-6')}
          >
            <Settings className="size-3.5" />
          </button>
        </div>
      </div>
      {activeTool ? (
        <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-1.5">
          <button
            type="button"
            data-enso="secretary-panel-back"
            onClick={() => setTab('workbench')}
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            {t('Back to workbench')}
          </button>
          <span className="text-[12px] font-medium text-foreground">{t(activeTool.label)}</span>
        </div>
      ) : (
        <div
          data-enso="secretary-panel-nav"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5"
        >
          <div className="inline-flex shrink-0 items-center rounded-lg bg-muted/70 p-0.5">
            {(['workbench', 'daily'] as const).map((key) => {
              const active = tab === key;
              const label = key === 'workbench' ? t('Workbench') : t('Daily board');
              return (
                <button
                  key={key}
                  type="button"
                  data-enso="secretary-panel-tab"
                  data-tab={key}
                  data-active={active || undefined}
                  onClick={() => setTab(key)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] whitespace-nowrap transition-colors',
                    active
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <span>{label}</span>
                  {key === 'daily' && completedToday > 0 && (
                    <span
                      data-enso="secretary-daily-completed-count"
                      className="text-[10.5px] leading-none tabular-nums text-subtle-foreground"
                    >
                      {completedToday}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {secretaries.length > 1 && (
            <select
              data-enso="secretary-board-filter"
              aria-label={t('All secretaries')}
              value={tab === 'daily' && filterId === 'all' ? 'own' : filterId}
              onChange={(event) => setFilterId(event.target.value)}
              className="max-w-[132px] min-w-0 truncate rounded-md border border-border/70 bg-transparent px-2 py-0.5 text-[11.5px] text-muted-foreground outline-none hover:text-foreground"
            >
              <option value="own">{view.name}</option>
              {tab === 'workbench' && <option value="all">{t('All secretaries')}</option>}
              {secretaries
                .filter((entry) => entry.id !== secretaryId)
                .map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name ?? t('Secretary')}
                  </option>
                ))}
            </select>
          )}
        </div>
      )}
      <div
        data-enso="secretary-panel-scroll"
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        {tab === 'workbench' && (
          <SecretaryWorkbench name={view.name} secretaryId={secretaryId} filterId={filterId} />
        )}
        {tab === 'daily' && <SecretaryDailyBoard secretaryId={dailySecretaryId} />}
        {tab === 'memory' && <SecretaryMemoryPanel secretaryId={secretaryId} />}
        {tab === 'contact' && (
          // 手机上打不开桌面设置页，联系方式与主人身份必须在面板里直接管理；
          // 与设置页同一实现，分组卡片排版走同一套 frames
          <div className="px-3 pb-4">
            <SecretaryContactPanel
              secretaryId={secretaryId}
              frames={{
                owner: (node) => (
                  <SettingsSection title={t('Owner identity')} rowId="contacts.owner">
                    {node}
                  </SettingsSection>
                ),
                channels: (node) => (
                  <SettingsSection title={t('Contact channels')} rowId="contacts.channels">
                    {node}
                  </SettingsSection>
                ),
              }}
            />
          </div>
        )}
        {tab === 'skills' && <SecretarySkillsPanel secretaryId={secretaryId} />}
        {tab === 'schedules' && (
          <SecretarySchedulePanel
            schedules={schedules}
            name={view.name}
            onReload={loadSchedules}
            secretaryId={secretaryId}
          />
        )}
      </div>
    </div>
  );
}

/** 面板拿到的秘书状态还没启用（未读到或读到旧的）：给出提示并主动重读，不留一整块白 */
function SecretaryPanelPending({ onReload }: { onReload: () => void }) {
  const { t } = useI18n();
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  useEffect(() => {
    reloadRef.current();
  }, []);
  return (
    <div
      data-enso="secretary-panel-pending"
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <p className="text-[12.5px] text-muted-foreground">{t('Loading secretary…')}</p>
      <button
        type="button"
        data-enso="secretary-panel-reload"
        onClick={onReload}
        className="rounded-md border border-border px-3 py-1 text-[12px] text-muted-foreground hover:text-foreground"
      >
        {t('Retry')}
      </button>
    </div>
  );
}
