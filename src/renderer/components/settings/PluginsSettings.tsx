import type { PluginArtifactInfo } from '@shared/extensionPlugins/protocol';
import { describeSessionOpen } from '@shared/extensionPlugins/sessionOpen';
import type {
  ExtensionPluginConfigField,
  ExtensionPluginInstallPreview,
  ExtensionPluginSummary,
  RegistryNotice,
} from '@shared/extensionPlugins/types';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Copy,
  FolderOpen,
  Link2,
  Package,
  PackagePlus,
  Puzzle,
  RefreshCw,
  RotateCw,
  Settings2,
  Store,
  Trash2,
  X,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { copyText } from '@/lib/copyText';
import { cn } from '@/lib/utils';
import { PluginArtifactList } from '@/plugins/artifactViews';
import { coerceConfigValue } from '@/plugins/configValue';
import { PluginIcon } from '@/plugins/PluginIcon';
import { pluginPermissionLabel } from '@/plugins/pluginMeta';
import { openSettings } from '@/stores/appView';
import { usePluginThemesStore } from '@/stores/pluginThemes';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsRow,
  SettingsSearch,
  SettingsSection,
  SettingsSegmented,
  SettingsSubRow,
  SettingsSwitch,
} from './kit';
import { NewSessionBadge } from './NewSessionBadge';
import { MarketInspectorPane, MarketMasterPane, usePluginMarket } from './PluginMarket';
import { PluginModelConfigField } from './PluginModelConfigField';
import { PluginReadmeBody } from './PluginReadmeDialog';
import {
  openNewPluginConversation,
  PLUGIN_CREATE_PROMPT_KEY,
  pluginCreateProjectId,
} from './pluginCreate';
import {
  type PluginSortChoice,
  readPluginSortChoice,
  sortPlugins,
  toggleSortDirection,
  withSortKey,
  writePluginSortChoice,
} from './pluginSorting';
import {
  availableInstalledTabs,
  countAttentionPlugins,
  filterInstalledPlugins,
  type InstalledInspectorTab,
  type PluginStatusTone,
  type PluginWorkspaceMode,
  pluginStatusTone,
  resolveInspectorState,
  resolveSelectedId,
} from './pluginWorkspaceModel';
import { RegistryNoticeBanner } from './RegistryNoticeBanner';

/** 插件配置表单：密钥不回显，留空保持不变 */
export function ExtensionPluginConfigForm({ pluginId }: { pluginId: string }) {
  const { t } = useI18n();
  const [fields, setFields] = React.useState<ExtensionPluginConfigField[]>([]);
  const [draft, setDraft] = React.useState<Record<string, string | boolean | null>>({});
  const [message, setMessage] = React.useState<{ error: boolean; text: string } | null>(null);

  const load = React.useCallback(async () => {
    const result = await window.electronAPI.extensionPlugins.configGet(pluginId);
    if (result.ok) setFields(result.fields);
    else setMessage({ error: true, text: result.error });
    setDraft({});
  }, [pluginId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    const patch: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(draft)) {
      const field = fields.find((item) => item.key === key);
      if (!field || (field.secret && value === '')) continue;
      const coerced = coerceConfigValue(field, value);
      if (!coerced.ok) {
        setMessage({ error: true, text: `${field.title}：${coerced.error}` });
        return;
      }
      patch[key] = coerced.value;
    }
    const result = await window.electronAPI.extensionPlugins.configSet(pluginId, patch);
    setMessage(
      result.ok
        ? { error: false, text: t('Saved. New calls use it right away.') }
        : { error: true, text: result.error ?? '' }
    );
    if (result.ok) await load();
  };

  const textOf = (field: ExtensionPluginConfigField) => {
    const drafted = draft[field.key];
    if (typeof drafted === 'string') return drafted;
    if (drafted === null) return '';
    if (field.secret) return '';
    return field.value ?? (field.default !== undefined ? String(field.default) : '');
  };

  const checkedOf = (field: ExtensionPluginConfigField) => {
    const drafted = draft[field.key];
    if (typeof drafted === 'boolean') return drafted;
    const raw =
      field.value ?? (typeof field.default === 'boolean' ? String(field.default) : 'false');
    return raw === 'true';
  };

  return (
    <div className="space-y-4">
      {fields.map((field) => (
        <div key={field.key} className="space-y-1.5">
          <p className="font-medium text-[13px] leading-5">
            {field.title}
            <span className="ml-2 font-mono font-normal text-[11px] text-muted-foreground">
              {field.key}
            </span>
          </p>
          {field.description && (
            <p className="text-[12px] text-muted-foreground leading-[18px]">{field.description}</p>
          )}
          {field.multiline && field.type === 'string' ? (
            <div className="flex items-start gap-2">
              <Textarea
                autoComplete="off"
                rows={4}
                value={textOf(field)}
                placeholder={
                  field.secret && field.set ? t('Set (leave blank to keep)') : t('Not set')
                }
                className="min-w-0 flex-1"
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))
                }
              />
              {field.set && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setDraft((prev) => ({ ...prev, [field.key]: null }))}
                >
                  {t('Clear value')}
                </Button>
              )}
            </div>
          ) : field.secret ||
            field.type === 'string' ||
            field.type === 'number' ||
            field.type === 'path' ? (
            <div className="flex items-center gap-2">
              <Input
                type={field.secret ? 'password' : field.type === 'number' ? 'number' : 'text'}
                autoComplete="off"
                inputMode={field.type === 'number' ? 'decimal' : undefined}
                min={field.type === 'number' ? field.min : undefined}
                max={field.type === 'number' ? field.max : undefined}
                value={textOf(field)}
                placeholder={
                  field.secret && field.set ? t('Set (leave blank to keep)') : t('Not set')
                }
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))
                }
              />
              {field.type === 'path' && !field.secret && !window.electronAPI.remote && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void window.electronAPI.extensionPlugins
                      .pickPath(field.pathKind === 'directory' ? 'directory' : 'file')
                      .then((result) => {
                        if (result.ok && 'path' in result)
                          setDraft((prev) => ({ ...prev, [field.key]: result.path }));
                      });
                  }}
                >
                  {field.pathKind === 'directory' ? '选择文件夹' : '选择文件'}
                </Button>
              )}
              {field.set && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setDraft((prev) => ({ ...prev, [field.key]: null }))}
                >
                  {t('Clear value')}
                </Button>
              )}
            </div>
          ) : field.type === 'boolean' ? (
            <Switch
              checked={checkedOf(field)}
              onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, [field.key]: checked }))}
            />
          ) : field.type === 'model' ? (
            <PluginModelConfigField
              value={textOf(field)}
              onChange={(value) => setDraft((prev) => ({ ...prev, [field.key]: value }))}
            />
          ) : (
            <Select
              items={Object.fromEntries((field.options ?? []).map((option) => [option, option]))}
              value={textOf(field)}
              onValueChange={(value) => {
                if (typeof value === 'string')
                  setDraft((prev) => ({ ...prev, [field.key]: value }));
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder="请选择" />
              </SelectTrigger>
              <SelectPopup>
                {(field.options ?? []).map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
        </div>
      ))}
      {message && (
        <p
          className={cn(
            'text-[12px]',
            message.error ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {message.text}
        </p>
      )}
      <div className="pt-1">
        <Button size="sm" disabled={Object.keys(draft).length === 0} onClick={() => void save()}>
          {t('Save')}
        </Button>
      </div>
    </div>
  );
}

/** 超过这个行数就退回纯文本，避免几千个节点卡住面板 */
const MAX_LOG_LINES = 5000;
/** 与 Main 的 PluginLogger 写入格式一致：`<ISO> [level] message`；无前缀的是上一条的续行 */
const LOG_HEAD =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (\[(debug|info|warn|error)\] .*)$/;
/** 状态色本身是给底色用的，直接当字色在亮色（warn）和暗色（error）下都太淡；向前景色混一点，两种主题都清楚 */
const LOG_LEVEL_CLASS = {
  debug: 'text-muted-foreground/70',
  info: 'text-muted-foreground',
  warn: 'text-[color-mix(in_oklab,var(--color-warning)_60%,var(--color-foreground))]',
  error: 'text-[color-mix(in_oklab,var(--color-destructive)_55%,var(--color-foreground))]',
} as const;

type LogLine = { time: string | null; body: string; level: keyof typeof LOG_LEVEL_CLASS };

function parseLogLines(text: string): LogLine[] | null {
  const raw = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  if (raw.length > MAX_LOG_LINES) return null;
  let level: LogLine['level'] = 'info';
  return raw.map((line) => {
    const head = LOG_HEAD.exec(line);
    if (!head) return { time: null, body: line, level };
    level = head[3] as LogLine['level'];
    return { time: head[1] ?? null, body: head[2] ?? '', level };
  });
}

function ExtensionPluginLogs({ pluginId }: { pluginId: string }) {
  const { t } = useI18n();
  const pluginLoggingEnabled = useSettingsStore((state) => state.pluginLoggingEnabled === true);
  /** recent：Main 内存里的最近日志，开关关闭也有；file：日志文件末尾 */
  const [source, setSource] = React.useState<'recent' | 'file'>('recent');
  const [text, setText] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const load = React.useCallback(async () => {
    const api = window.electronAPI.extensionPlugins;
    const result =
      source === 'file' ? await api.logs(pluginId, { file: true }) : await api.logs(pluginId);
    setText(result.ok ? result.text : result.error);
  }, [pluginId, source]);
  React.useEffect(() => {
    void load();
  }, [load]);
  const loggingWasOn = React.useRef(pluginLoggingEnabled);
  React.useEffect(() => {
    if (!loggingWasOn.current && pluginLoggingEnabled) void load();
    loggingWasOn.current = pluginLoggingEnabled;
  }, [pluginLoggingEnabled, load]);
  React.useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const lines = React.useMemo(() => (text ? parseLogLines(text) : null), [text]);
  const showBody = source === 'recent' || pluginLoggingEnabled || (text !== null && text !== '');
  React.useLayoutEffect(() => {
    const box = scrollRef.current;
    if (box && text) box.scrollTop = box.scrollHeight;
  }, [text]);
  return (
    <div className="space-y-3">
      {!pluginLoggingEnabled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/8 px-4 py-3">
          <div className="min-w-0">
            <p className="font-medium text-[13px]">{t('Plugin logging is off')}</p>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              {t(
                'Only recent logs are kept in memory while off and are lost on restart. Existing log files are kept.'
              )}
            </p>
          </div>
          <SettingsButton onClick={() => openSettings({ category: 'logs', rowId: 'logs.root' })}>
            {t('Enable plugin logging')}
          </SettingsButton>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SettingsSegmented
          value={source}
          onValueChange={(next) => {
            setText(null);
            setSource(next);
          }}
          aria-label={t('Log source')}
          options={[
            { value: 'recent', label: t('Recent (memory)') },
            { value: 'file', label: t('Log file') },
          ]}
        />
        <div className="flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('Copy')}
            title={copied ? t('Copied') : t('Copy')}
            disabled={!text}
            onClick={() => {
              if (!text) return;
              void copyText(text).then((ok) => ok && setCopied(true));
            }}
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          </Button>
          <Button size="icon" variant="ghost" aria-label={t('Refresh')} onClick={() => void load()}>
            <RefreshCw className="size-4" />
          </Button>
        </div>
      </div>
      {showBody && text && !lines && (
        <p className="text-[12px] text-muted-foreground">
          {t('Log too large, showing plain text')}
        </p>
      )}
      {showBody && (
        <div
          ref={scrollRef}
          className="max-h-[min(62vh,560px)] min-h-[240px] select-text overflow-auto rounded-xl bg-muted/35 p-3.5 font-mono text-[12px] text-muted-foreground leading-relaxed"
        >
          {lines ? (
            lines.map((line, index) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: 日志行无稳定标识，按位置渲染
                key={index}
                data-log-level={line.level}
                className={cn('whitespace-pre-wrap break-words', LOG_LEVEL_CLASS[line.level])}
              >
                {line.time && (
                  <>
                    <span data-log-time className="text-muted-foreground/60">
                      {line.time}
                    </span>{' '}
                  </>
                )}
                {line.body}
              </div>
            ))
          ) : (
            <pre className="whitespace-pre-wrap break-words">
              {text === null ? '' : text || t('No logs yet')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function PluginErrorText({ message }: { message: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <span className="block space-y-1">
      <span
        className={cn(
          'block select-text break-all font-mono text-[12px] text-destructive leading-relaxed',
          open ? 'max-h-48 overflow-auto whitespace-pre-wrap' : 'line-clamp-2'
        )}
      >
        {message}
      </span>
      {message.length > 120 && (
        <button
          type="button"
          className="text-[12px] text-muted-foreground hover:text-foreground"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起' : '展开全部'}
        </button>
      )}
    </span>
  );
}

function PermissionLines({
  permissions,
  styles = false,
  added = [],
}: {
  permissions: readonly string[];
  styles?: boolean;
  /** 更新时新增的权限：单独标出 */
  added?: readonly string[];
}) {
  const { t } = useI18n();
  if (permissions.length === 0)
    return styles ? null : <p className="text-[12px] text-muted-foreground">无特殊权限</p>;
  return (
    <ul className="divide-y divide-border/40 rounded-xl bg-muted/25 px-4">
      {permissions.map((permission) => {
        const isAdded = added.includes(permission);
        return (
          <li
            key={permission}
            className={cn(
              'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5 text-[13px]',
              isAdded && 'font-medium text-amber-700 dark:text-amber-400'
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {isAdded && (
                <Badge variant="warning" className="shrink-0 text-[11px]">
                  {t('Added')}
                </Badge>
              )}
              <span className={!isAdded ? 'text-foreground/90' : undefined}>
                {pluginPermissionLabel(permission)}
              </span>
            </span>
            <span
              className={cn(
                'shrink-0 font-mono text-[11.5px]',
                !isAdded && 'text-muted-foreground/80'
              )}
            >
              {permission}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function scheduleLine(item: {
  id: string;
  intervalSeconds: number;
  lastRunAt?: number;
  lastError?: string;
}) {
  const every =
    item.intervalSeconds >= 60 && item.intervalSeconds % 60 === 0
      ? `每 ${item.intervalSeconds / 60} 分钟`
      : `每 ${item.intervalSeconds} 秒`;
  const last = item.lastRunAt ? ` · 最近 ${new Date(item.lastRunAt).toLocaleString()}` : '';
  return `${item.id} · ${every}${last}${item.lastError ? ` · ${item.lastError}` : ''}`;
}

function capabilitySummary(plugin: ExtensionPluginSummary): string {
  return [
    plugin.permissions.length > 0 ? `${plugin.permissions.length} 项权限` : '',
    (plugin.events?.length ?? 0) > 0 ? `${plugin.events?.length} 个事件` : '',
    (plugin.schedules?.length ?? 0) > 0 ? `${plugin.schedules?.length} 个定时任务` : '',
    plugin.hasRenderer ? '界面代码' : '',
    plugin.crossSessionInject !== undefined ? '跨会话投递开关' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function PluginCapabilityBlock({
  permissions,
  addedPermissions,
  env,
  interop,
  resident,
  running,
  styles,
  trustedUi,
  events,
  schedules,
}: {
  permissions: readonly string[];
  addedPermissions?: readonly string[];
  env?: readonly string[];
  interop?: readonly string[];
  resident?: boolean;
  running?: boolean;
  styles?: boolean;
  /** 带 ui.js：与主界面同权运行，不受权限清单约束 */
  trustedUi?: boolean;
  events?: readonly { event: string; mode: string; failClosed?: boolean }[];
  schedules?: readonly {
    id: string;
    intervalSeconds: number;
    lastRunAt?: number;
    lastError?: string;
  }[];
}) {
  const hasExtras =
    Boolean(trustedUi) ||
    Boolean(resident) ||
    Boolean(styles) ||
    (env?.length ?? 0) > 0 ||
    (interop?.length ?? 0) > 0 ||
    (events?.length ?? 0) > 0 ||
    (schedules?.length ?? 0) > 0;

  return (
    <div className="space-y-3">
      <PermissionLines
        permissions={permissions}
        styles={styles || trustedUi}
        added={addedPermissions}
      />
      {hasExtras && (
        <div className="space-y-1.5">
          {trustedUi && <TrustedUiLine />}
          {resident && (
            <p className="text-[12px] text-foreground/85">
              常驻进程
              {running === undefined ? '' : running ? '：运行中' : '：未运行'}
            </p>
          )}
          {styles && (
            <p className="text-[12px] text-foreground/85">
              修改界面样式：主题 CSS 可以改变应用的任意界面
            </p>
          )}
          {(env?.length ?? 0) > 0 && (
            <p className="text-[12px] text-foreground/85">
              环境变量：<span className="font-mono">{env?.join(', ')}</span>
            </p>
          )}
          {(interop?.length ?? 0) > 0 && (
            <p className="text-[12px] text-foreground/85">
              可调用插件：<span className="font-mono">{interop?.join(', ')}</span>
            </p>
          )}
          {events && events.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {events.map((event) => (
                <span
                  key={`${event.event}:${event.mode}`}
                  className={cn(
                    'inline-flex items-center rounded-md px-2.5 py-1 text-[12px] leading-4',
                    event.mode === 'intercept'
                      ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                      : 'bg-muted/45 text-muted-foreground'
                  )}
                >
                  事件 {event.event} · {event.mode === 'intercept' ? '拦截' : '观察'}
                  {event.failClosed ? ' · 失败即拒绝' : ''}
                </span>
              ))}
            </div>
          )}
          {schedules?.map((item) => (
            <p key={item.id} className="text-[12px] text-foreground/85">
              定时任务 {scheduleLine(item)}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function TrustedUiLine() {
  return (
    <p className="rounded-lg bg-amber-500/8 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-400">
      界面代码：运行在主界面里，可读写页面内容、调用界面能力，不受上面权限清单约束；只安装信任的插件
    </p>
  );
}

function InstallPreviewTitle({ preview }: { preview: ExtensionPluginInstallPreview }) {
  const { t } = useI18n();
  return (
    <>
      {preview.name}{' '}
      <span className="font-mono font-normal text-[14px] text-muted-foreground tabular-nums">
        {preview.version}
      </span>
      {preview.existingVersion && (
        <span className="ml-2 font-normal text-[13px] text-muted-foreground">
          {t('updating from {{version}}', { version: preview.existingVersion })}
        </span>
      )}
    </>
  );
}

function InstallPreviewDetails({ preview }: { preview: ExtensionPluginInstallPreview }) {
  const { t } = useI18n();
  return (
    <>
      {preview.existingVersion && preview.expands && (
        <p className="rounded-xl bg-amber-500/8 px-4 py-3 text-[12px] text-amber-700 dark:text-amber-400">
          {t(
            'This update asks for more than {{version}}. {{version}} keeps running until you allow the update in the plugin list.',
            { version: preview.existingVersion }
          )}
        </p>
      )}
      <PluginCapabilityBlock
        permissions={preview.permissions}
        addedPermissions={preview.addedPermissions}
        env={preview.env}
        interop={preview.interop}
        resident={preview.resident}
        styles={preview.styles}
        trustedUi={preview.hasRenderer}
        events={preview.events}
        schedules={preview.schedules}
      />
      {preview.mcpServers.map((server) => (
        <p key={server.name} className="font-mono text-[12px]">
          {server.command} {server.args.join(' ')}
        </p>
      ))}
      {preview.mcpTools.length > 0 && (
        <p className="text-[12px] text-muted-foreground">
          {t('Host MCP tools it may call')}：
          <span className="font-mono">{preview.mcpTools.join(', ')}</span>
        </p>
      )}
      {preview.viewEmbeds.length > 0 && (
        <p className="text-[12px]">
          嵌入的外部页面：<span className="font-mono">{preview.viewEmbeds.join(', ')}</span>
        </p>
      )}
      {preview.sessionOpen && describeSessionOpen(preview.sessionOpen) && (
        <p className="text-[12px]">
          会话打开时按会话追加：
          <span className="font-mono">{describeSessionOpen(preview.sessionOpen)}</span>
        </p>
      )}
      {preview.warnings.map((warning) => (
        <p key={warning} className="text-[12px] text-muted-foreground">
          {warning}
        </p>
      ))}
    </>
  );
}

/** 确认按钮出现后稍等才可点：防止连点或按住回车把刚弹出的权限确认直接点掉 */
const CONFIRM_ARM_MS = 1000;

function ConfirmInstallButton({
  token,
  busy,
  onConfirm,
}: {
  token: string;
  busy: boolean;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [armed, setArmed] = React.useState<string | null>(null);
  React.useEffect(() => {
    const timer = setTimeout(() => setArmed(token), CONFIRM_ARM_MS);
    return () => clearTimeout(timer);
  }, [token]);
  return (
    <Button size="sm" disabled={busy || armed !== token} onClick={onConfirm}>
      {busy ? <Spinner /> : t('Install')}
    </Button>
  );
}

function InstallPreviewPane({
  preview,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: ExtensionPluginInstallPreview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-plugin-install-preview=""
      role="region"
      aria-label={t('Install preview')}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <p className="font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
          {t('Install preview')}
        </p>
        <h2 className="mt-1 font-semibold text-[17px] leading-6 tracking-[-0.015em]">
          <InstallPreviewTitle preview={preview} />
        </h2>
        <p className="mt-0.5 font-mono text-[12px] text-muted-foreground">{preview.id}</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-4">
          <InstallPreviewDetails preview={preview} />
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-border/60 border-t px-7 py-3.5 max-sm:px-4">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <ConfirmInstallButton token={preview.token} busy={busy} onConfirm={onConfirm} />
      </div>
    </div>
  );
}

function ExtensionPluginArtifacts({ pluginId }: { pluginId: string }) {
  const [items, setItems] = React.useState<PluginArtifactInfo[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    const result = await window.electronAPI.extensionPlugins.artifactsList(pluginId);
    if (result.ok) {
      setItems(result.artifacts);
      setError(null);
    } else setError(result.error);
  }, [pluginId]);
  React.useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="font-medium text-[13px]">产出文件</p>
        <SettingsButton size="icon" variant="ghost" aria-label="刷新" onClick={() => void load()}>
          <RefreshCw className="size-4" />
        </SettingsButton>
      </div>
      {error && <p className="text-[12px] text-destructive">{error}</p>}
      <PluginArtifactList
        artifacts={items ?? []}
        onDelete={(id) => {
          void window.electronAPI.extensionPlugins.artifactDelete(id).then((result) => {
            if (result.ok) void load();
            else setError(result.error ?? '删除失败');
          });
        }}
      />
    </div>
  );
}

const STATUS_DOT_CLASS: Record<PluginStatusTone, string> = {
  enabled: 'bg-emerald-500',
  pending: 'bg-amber-500',
  update: 'bg-primary',
  crashed: 'bg-destructive',
  disabled: 'bg-muted-foreground/35',
};

function InstalledPluginListItem({
  plugin,
  selected,
  onSelect,
}: {
  plugin: ExtensionPluginSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const tone = pluginStatusTone(plugin);
  const summary = capabilitySummary(plugin);
  const hint = plugin.pendingVersion
    ? '待授权'
    : plugin.availableVersion
      ? t('Update')
      : plugin.state === 'crashed'
        ? t('Stopped after crashes')
        : summary;

  return (
    <button
      type="button"
      data-plugin-id={plugin.id}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        selected ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
          plugin.state === 'enabled' ? 'text-foreground' : 'text-muted-foreground'
        )}
      >
        <PluginIcon pluginId={plugin.id} icon={plugin.icon} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate font-medium text-[13px] leading-5',
            plugin.state === 'crashed' && 'text-destructive'
          )}
        >
          {plugin.name}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted-foreground leading-4">
          <span className="shrink-0 font-mono tabular-nums">v{plugin.version}</span>
          {hint && (
            <span
              className={cn(
                'truncate',
                plugin.pendingVersion && 'text-amber-600 dark:text-amber-400',
                !plugin.pendingVersion && plugin.availableVersion && 'text-primary',
                plugin.state === 'crashed' && 'text-destructive'
              )}
            >
              · {hint}
            </span>
          )}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT_CLASS[tone])}
      />
    </button>
  );
}

function InstalledPluginInspector({
  plugin,
  tab,
  themeErrors,
  busy,
  downloading,
  onTabChange,
  onUpdate,
  onReinstall,
  onOpenSettingsPage,
  onMobileBack,
}: {
  plugin: ExtensionPluginSummary;
  tab: InstalledInspectorTab;
  themeErrors?: readonly string[];
  busy: boolean;
  downloading: boolean;
  onTabChange: (tab: InstalledInspectorTab) => void;
  onUpdate: () => void;
  onReinstall: () => void;
  onOpenSettingsPage?: (pluginId: string) => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const [pendingUninstall, setPendingUninstall] = React.useState(false);
  const [approving, setApproving] = React.useState(false);
  const approvePending = async () => {
    setApproving(true);
    try {
      const res = await window.electronAPI.extensionPlugins.approvePending(plugin.id);
      if (!res.ok) addToast({ type: 'error', title: res.error ?? t('Install failed') });
    } finally {
      setApproving(false);
    }
  };
  const canOpenPage =
    plugin.state === 'enabled' &&
    plugin.settingsPage !== undefined &&
    onOpenSettingsPage !== undefined;
  const tabs = availableInstalledTabs(plugin, canOpenPage);
  const summary = capabilitySummary(plugin);
  const hasRuntimeControls =
    plugin.crossSessionInject !== undefined ||
    plugin.phonePush !== undefined ||
    plugin.devWatch !== undefined;

  const tabLabel = (item: InstalledInspectorTab): string => {
    switch (item) {
      case 'overview':
        return t('Overview');
      case 'config':
        return t('Configure');
      case 'logs':
        return t('Plugin logs');
      case 'artifacts':
        return '产出文件';
      case 'guide':
        return t('Usage guide');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
        <SettingsButton size="xs" variant="ghost" onClick={onMobileBack}>
          <ArrowLeft className="size-3.5" />
          {t('Back to list')}
        </SettingsButton>
      </div>

      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div
              className={cn(
                'flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                plugin.state === 'enabled' ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              <PluginIcon pluginId={plugin.id} icon={plugin.icon} className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  className={cn(
                    'truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                    plugin.state === 'crashed' && 'text-destructive'
                  )}
                >
                  {plugin.name}
                </h2>
                {plugin.state === 'crashed' && (
                  <Badge variant="destructive" className="font-normal text-[11px]">
                    {t('Stopped after crashes')}
                  </Badge>
                )}
                {plugin.availableVersion && (
                  <Badge className="font-normal text-[11px]">{t('Update')}</Badge>
                )}
                {plugin.pendingVersion && (
                  <Badge variant="warning" className="font-normal text-[11px]">
                    待授权
                  </Badge>
                )}
                {plugin.hasRenderer && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    受信任界面
                  </Badge>
                )}
                {plugin.devWatch && (
                  <Badge variant="secondary" className="font-normal text-[11px]">
                    开发模式
                  </Badge>
                )}
                {plugin.resident && (
                  <Badge
                    variant={plugin.running ? 'secondary' : 'outline'}
                    className="font-normal text-[11px]"
                  >
                    {plugin.running ? '常驻运行中' : '常驻未运行'}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground tabular-nums">
                {plugin.id} · v{plugin.version}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canOpenPage && (
              <SettingsButton
                size="sm"
                variant="outline"
                aria-label={t('Configure')}
                onClick={() => onOpenSettingsPage(plugin.id)}
              >
                <Settings2 className="size-3.5" />
                {t('Configure')}
              </SettingsButton>
            )}
            {plugin.source && (
              <SettingsButton
                size="icon"
                variant="ghost"
                disabled={busy || downloading}
                aria-label={t('Reinstall from source')}
                title={
                  plugin.source.kind === 'url'
                    ? `${t('Reinstall from source')}: ${plugin.source.url}`
                    : t('Reinstall from source')
                }
                onClick={onReinstall}
              >
                <RotateCw className="size-4" />
              </SettingsButton>
            )}
            <SettingsButton
              size="icon"
              variant="ghost"
              aria-label={t('Uninstall')}
              title={t('Uninstall')}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => setPendingUninstall(true)}
            >
              <Trash2 className="size-4" />
            </SettingsButton>
            <div className="mx-1 h-5 w-px bg-border/70" />
            <SettingsSwitch
              checked={plugin.state === 'enabled'}
              onCheckedChange={(enabled) =>
                void window.electronAPI.extensionPlugins.setEnabled(plugin.id, enabled)
              }
            />
          </div>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={plugin.name}
        className="flex shrink-0 items-center gap-5 overflow-x-auto border-border/60 border-b px-7 max-sm:px-4"
      >
        {tabs.map((item) => {
          const active = tab === item;
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onTabChange(item)}
              className={cn(
                '-mb-px shrink-0 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                active
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              {tabLabel(item)}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        {tab === 'overview' && (
          <div className="max-w-3xl space-y-6">
            {plugin.pendingVersion && (
              <div className="space-y-3 rounded-xl bg-amber-500/8 px-4 py-3.5 text-amber-700 dark:text-amber-400">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium text-[13px]">
                    {t('{{version}} asks for more and is waiting for approval', {
                      version: plugin.pendingVersion,
                    })}
                  </p>
                  <div className="flex items-center gap-1.5">
                    <SettingsButton
                      size="xs"
                      variant="default"
                      disabled={approving}
                      onClick={() => void approvePending()}
                    >
                      {approving ? <Spinner /> : t('Allow')}
                    </SettingsButton>
                    <SettingsButton
                      size="xs"
                      variant="ghost"
                      disabled={approving}
                      onClick={() =>
                        void window.electronAPI.extensionPlugins.rejectPending(plugin.id)
                      }
                    >
                      {t('Keep current')}
                    </SettingsButton>
                  </div>
                </div>
                {((plugin.pendingPermissions?.length ?? 0) > 0 || plugin.pendingRenderer) && (
                  <div className="space-y-1 border-amber-500/20 border-t pt-2.5">
                    <p className="text-[12px] text-muted-foreground">待同意</p>
                    <PermissionLines
                      permissions={plugin.pendingPermissions ?? []}
                      styles={plugin.pendingRenderer}
                    />
                    {plugin.pendingRenderer && (
                      <p className="text-[12px] text-amber-700 dark:text-amber-400">
                        新增界面代码：运行在主界面里，不受权限清单约束
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {plugin.availableVersion && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-primary/6 px-4 py-3">
                <span className="font-medium text-[13px] text-primary">
                  {t('Version {{version}} is available', { version: plugin.availableVersion })}
                </span>
                <SettingsButton
                  size="xs"
                  variant="default"
                  disabled={busy || downloading}
                  onClick={onUpdate}
                >
                  {downloading ? <Spinner /> : t('Update')}
                </SettingsButton>
              </div>
            )}

            {plugin.updateCheckError && (
              <p className="text-[12px] text-muted-foreground">
                {t('Update check failed: {{reason}}', { reason: plugin.updateCheckError })}
              </p>
            )}

            {plugin.lastError && (
              <div className="rounded-xl bg-destructive/8 px-4 py-3">
                <PluginErrorText message={plugin.lastError.message} />
              </div>
            )}

            {themeErrors && themeErrors.length > 0 && (
              <div className="space-y-2 rounded-xl bg-destructive/8 px-4 py-3">
                {themeErrors.map((item) => (
                  <PluginErrorText key={item} message={`主题加载失败：${item}`} />
                ))}
              </div>
            )}

            {plugin.interceptBreakers && plugin.interceptBreakers.length > 0 && (
              <div className="space-y-1 rounded-xl bg-amber-500/8 px-4 py-3 text-[12px] text-amber-700 dark:text-amber-400">
                {plugin.interceptBreakers.map((breaker) => (
                  <p key={breaker.event}>
                    {breaker.event} 检查连续失败，临时放行到{' '}
                    {new Date(breaker.until).toLocaleTimeString()}
                  </p>
                ))}
              </div>
            )}

            {(plugin.description || summary) && (
              <div className="space-y-1">
                {plugin.description && (
                  <p className="text-[13px] text-foreground/90 leading-relaxed">
                    {plugin.description}
                  </p>
                )}
                {summary && <p className="text-[12px] text-muted-foreground">{summary}</p>}
              </div>
            )}

            <section className="space-y-2.5">
              <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                {t('Permissions & capabilities')}
              </h3>
              <PluginCapabilityBlock
                permissions={plugin.permissions}
                resident={plugin.resident}
                running={plugin.running}
                styles={plugin.themes.some((theme) => theme.css !== undefined)}
                trustedUi={plugin.hasRenderer}
                events={plugin.events}
                schedules={plugin.schedules}
              />
            </section>

            {hasRuntimeControls && (
              <section className="space-y-2">
                <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                  {t('Runtime controls')}
                </h3>
                <div className="divide-y divide-border/50 rounded-xl bg-muted/25">
                  {plugin.crossSessionInject !== undefined && (
                    <SettingsSubRow
                      rowId={`plugins.crossSessionInject-${plugin.id}`}
                      label="允许向任意运行中的会话发送消息"
                      description="关闭时只能发到发起调用的会话；开启后定时任务、常驻进程也能向其他项目和窗口的会话发消息并触发执行"
                    >
                      <SettingsSwitch
                        checked={plugin.crossSessionInject}
                        onCheckedChange={(allowed) =>
                          void window.electronAPI.extensionPlugins.setCrossSessionInject(
                            plugin.id,
                            allowed
                          )
                        }
                      />
                    </SettingsSubRow>
                  )}
                  {plugin.phonePush !== undefined && (
                    <SettingsSubRow
                      rowId={`plugins.phonePush-${plugin.id}`}
                      label="通知推到手机"
                      description="手机离线或在后台时，把这个插件的通知推到已配对的手机"
                    >
                      <SettingsSwitch
                        checked={plugin.phonePush}
                        onCheckedChange={(on) =>
                          void window.electronAPI.extensionPlugins
                            .setPhonePush(plugin.id, on)
                            .then((res) => {
                              if (!res.ok && res.error) addToast({ title: res.error });
                            })
                        }
                      />
                    </SettingsSubRow>
                  )}
                  {plugin.devWatch !== undefined && (
                    <SettingsSubRow
                      rowId={`plugins.devWatch-${plugin.id}`}
                      label="开发模式：目录改动后自动重装"
                      description="授权没扩大时直接替换；扩大时停下，需要从来源重新安装并同意。重启应用后关闭"
                    >
                      <SettingsSwitch
                        checked={plugin.devWatch}
                        onCheckedChange={(on) =>
                          void window.electronAPI.extensionPlugins
                            .setDevWatch(plugin.id, on)
                            .then((res) => {
                              if (!res.ok && res.error) addToast({ title: res.error });
                            })
                        }
                      />
                    </SettingsSubRow>
                  )}
                </div>
              </section>
            )}
          </div>
        )}

        {tab === 'config' && (
          <div className="max-w-2xl">
            <ExtensionPluginConfigForm key={plugin.id} pluginId={plugin.id} />
          </div>
        )}

        {tab === 'logs' && <ExtensionPluginLogs key={plugin.id} pluginId={plugin.id} />}

        {tab === 'artifacts' && (
          <div className="max-w-3xl">
            <ExtensionPluginArtifacts key={plugin.id} pluginId={plugin.id} />
          </div>
        )}

        {tab === 'guide' && (
          <div className="max-w-3xl">
            <PluginReadmeBody key={plugin.id} pluginId={plugin.id} from="installed" />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={pendingUninstall}
        onOpenChange={setPendingUninstall}
        title={t('Uninstall "{{name}}"?', { name: plugin.name })}
        description={t(
          'After uninstalling, "{{name}}" no longer loads. Its local files, saved data, configuration and logs are deleted.',
          { name: plugin.name }
        )}
        confirmLabel={t('Uninstall')}
        onConfirm={() => {
          void window.electronAPI.extensionPlugins.uninstall(plugin.id).then((res) => {
            if (!res.ok) addToast({ type: 'error', title: res.error ?? t('Uninstall failed') });
          });
        }}
      />
    </div>
  );
}

function MarketSplitBody({
  installedKey,
  initialQuery,
  disabled,
  preview,
  busy,
  mobileShowDetail,
  onSelectMobileDetail,
  onMobileBack,
  onInstall,
  onCancelPreview,
  onConfirmPreview,
}: {
  installedKey: string;
  initialQuery: string;
  disabled: boolean;
  preview: ExtensionPluginInstallPreview | null;
  busy: boolean;
  mobileShowDetail: boolean;
  onSelectMobileDetail: () => void;
  onMobileBack: () => void;
  onInstall: (id: string) => void;
  onCancelPreview: () => void;
  onConfirmPreview: () => void;
}) {
  const market = usePluginMarket({ installedKey, initialQuery });
  return (
    <>
      <div
        data-market=""
        data-installed={installedKey}
        className={cn(
          'flex min-h-0 flex-col bg-muted/20 md:col-start-1 md:row-start-2 md:border-border/60 md:border-r',
          mobileShowDetail && 'max-md:hidden'
        )}
      >
        <MarketMasterPane
          market={market}
          disabled={disabled || preview !== null}
          onSelectPlugin={onSelectMobileDetail}
        />
      </div>
      <div
        className={cn(
          'flex min-h-0 flex-col overflow-hidden bg-background md:col-start-2 md:row-span-2 md:row-start-1',
          !mobileShowDetail && 'max-md:hidden'
        )}
      >
        {preview !== null && (
          <InstallPreviewPane
            preview={preview}
            busy={busy}
            onCancel={onCancelPreview}
            onConfirm={onConfirmPreview}
          />
        )}
        <div hidden={preview !== null} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <MarketInspectorPane
            market={market}
            disabled={disabled}
            onInstall={onInstall}
            onMobileBack={onMobileBack}
          />
        </div>
      </div>
    </>
  );
}

/** Enso 自己的插件：安装时展示权限并征得同意，更新扩大授权要重新同意 */
const stagingInstallUrls = new Set<string>();
/** 只在「已安装」模式里挂载的可搜索行：搜索命中时要先切回已安装，行才找得到 */
const INSTALLED_MODE_ROWS: ReadonlySet<string> = new Set([
  'plugins.installed',
  'plugins.update-plugins-automatically',
]);

export function EnsoPluginsSettings({
  requestedInstallUrl = null,
  onRequestedInstallUrlConsumed,
  focusPluginId = null,
  onFocusPluginConsumed,
  requestedMarketQuery = null,
  onRequestedMarketQueryConsumed,
  onOpenSettingsPage,
  revealRowId = null,
}: {
  requestedInstallUrl?: string | null;
  onRequestedInstallUrlConsumed?: () => void;
  focusPluginId?: string | null;
  onFocusPluginConsumed?: () => void;
  requestedMarketQuery?: string | null;
  onRequestedMarketQueryConsumed?: () => void;
  onOpenSettingsPage?: (pluginId: string) => void;
  revealRowId?: string | null;
} = {}) {
  const { t } = useI18n();
  const pluginAutoUpdate = useSettingsStore((state) => state.pluginAutoUpdate !== false);
  const setPluginAutoUpdate = useSettingsStore((state) => state.setPluginAutoUpdate);
  const activeProjectId = useSessionsStore((state) =>
    state.activeId ? state.conversations[state.activeId]?.projectId : undefined
  );
  const fallbackProjectId = useSettingsStore((state) => state.projects[0]?.id);
  const canCreatePlugin = pluginCreateProjectId(activeProjectId, fallbackProjectId) !== undefined;
  const [plugins, setPlugins] = React.useState<ExtensionPluginSummary[]>([]);
  const [sortChoice, setSortChoice] = React.useState<PluginSortChoice>(readPluginSortChoice);
  const changeSort = (next: PluginSortChoice) => {
    setSortChoice(next);
    writePluginSortChoice(next);
  };
  const [installedQuery, setInstalledQuery] = React.useState('');
  const shownPlugins = React.useMemo(
    () => filterInstalledPlugins(sortPlugins(plugins, sortChoice), installedQuery),
    [plugins, sortChoice, installedQuery]
  );
  const sortDirectionLabel = sortChoice.direction === 'asc' ? t('Ascending') : t('Descending');
  const attentionCount = React.useMemo(() => countAttentionPlugins(plugins), [plugins]);
  const themeErrors = usePluginThemesStore((state) => state.errors);

  const [mode, setMode] = React.useState<PluginWorkspaceMode>('installed');
  const [selectedPluginId, setSelectedPluginId] = React.useState<string | null>(null);
  const [installedTab, setInstalledTab] = React.useState<InstalledInspectorTab>('overview');
  const [mobileDetail, setMobileDetail] = React.useState(false);

  const [preview, setPreview] = React.useState<ExtensionPluginInstallPreview | null>(null);
  const [previewOrigin, setPreviewOrigin] = React.useState<PluginWorkspaceMode>('installed');
  const marketStageGeneration = React.useRef(0);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [url, setUrl] = React.useState('');
  const [downloading, setDownloading] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [checkResult, setCheckResult] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<RegistryNotice | null>(null);
  const [marketQuery, setMarketQuery] = React.useState('');

  React.useEffect(() => {
    if (!requestedMarketQuery) return;
    setMarketQuery(requestedMarketQuery);
    setMode('market');
    setMobileDetail(false);
    onRequestedMarketQueryConsumed?.();
  }, [requestedMarketQuery, onRequestedMarketQueryConsumed]);

  const refresh = React.useCallback(async () => {
    try {
      setPlugins(await window.electronAPI.extensionPlugins.list());
    } catch {
      setPlugins([]);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    void window.electronAPI.extensionPlugins
      .registryNotice()
      .then(setNotice)
      .catch(() => setNotice(null));
    return window.electronAPI.extensionPlugins.onChanged(() => void refresh());
  }, [refresh]);

  const invalidateMarketStaging = React.useCallback(() => {
    marketStageGeneration.current += 1;
    if (preview && previewOrigin === 'market') {
      void window.electronAPI.extensionPlugins.discard(preview.token);
      setPreview(null);
      setPreviewOrigin('installed');
    }
  }, [preview, previewOrigin]);

  React.useEffect(() => {
    if (!focusPluginId) return;
    if (mode === 'market') {
      invalidateMarketStaging();
      setMode('installed');
      return;
    }
    setInstalledQuery('');
    setSelectedPluginId(focusPluginId);
    setInstalledTab('overview');
    setMobileDetail(true);
    if (!plugins.some((plugin) => plugin.id === focusPluginId)) return;
    const id = focusPluginId;
    window.requestAnimationFrame(() => {
      document.querySelector(`[data-plugin-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({
        block: 'center',
      });
    });
    onFocusPluginConsumed?.();
  }, [focusPluginId, plugins, mode, invalidateMarketStaging, onFocusPluginConsumed]);

  // revealRowId 在定位后仍保留，只对新值切一次模式，之后用户可以再切回市场
  const revealedRowId = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (revealRowId === revealedRowId.current) return;
    revealedRowId.current = revealRowId;
    if (!revealRowId || !INSTALLED_MODE_ROWS.has(revealRowId)) return;
    if (mode === 'market') {
      if (busy) return;
      invalidateMarketStaging();
    }
    setMode('installed');
    setMobileDetail(false);
  }, [revealRowId, mode, busy, invalidateMarketStaging]);

  const stage = async (kind: 'dir' | 'zip') => {
    setError(null);
    if (preview) void window.electronAPI.extensionPlugins.discard(preview.token);
    setPreview(null);
    setPreviewOrigin('installed');
    const result = await window.electronAPI.extensionPlugins.pickAndStage(kind);
    if (!result.ok) setError(result.error);
    else if (!('cancelled' in result)) setPreview(result.preview);
  };

  const stageUrl = async (raw?: string) => {
    const value = (raw ?? url).trim();
    if (!value) return;
    setError(null);
    setDownloading(true);
    if (preview) void window.electronAPI.extensionPlugins.discard(preview.token);
    setPreview(null);
    setPreviewOrigin('installed');
    const result = await window.electronAPI.extensionPlugins.stageFromUrl(value).finally(() => {
      setDownloading(false);
    });
    if (!result.ok) setError(result.error);
    else setPreview(result.preview);
  };
  const stageUrlRef = React.useRef(stageUrl);
  stageUrlRef.current = stageUrl;
  const urlInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!requestedInstallUrl) return;
    const installUrl = requestedInstallUrl;
    let cancelled = false;
    // StrictMode 会立刻卸掉第一次 effect；推迟到下一拍，避免对已卸载的实例发起暂存
    const timer = window.setTimeout(() => {
      if (cancelled || stagingInstallUrls.has(installUrl)) return;
      stagingInstallUrls.add(installUrl);
      setUrl(installUrl);
      urlInputRef.current?.focus();
      onRequestedInstallUrlConsumed?.();
      void stageUrlRef.current(installUrl).finally(() => {
        stagingInstallUrls.delete(installUrl);
      });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [requestedInstallUrl, onRequestedInstallUrlConsumed]);

  const restage = async (id: string, fromMarket = false, inMarket = false) => {
    setError(null);
    if (preview) void window.electronAPI.extensionPlugins.discard(preview.token);
    setPreview(null);
    setPreviewOrigin(inMarket ? 'market' : 'installed');
    setDownloading(true);
    const generation = marketStageGeneration.current;
    const api = window.electronAPI.extensionPlugins;
    const result = await (fromMarket ? api.marketStage(id) : api.restage(id)).finally(() => {
      setDownloading(false);
    });
    if (inMarket && generation !== marketStageGeneration.current) {
      if (result.ok) void api.discard(result.preview.token);
      return;
    }
    if (!result.ok) setError(result.error);
    else setPreview(result.preview);
  };

  const checkUpdates = async () => {
    setChecking(true);
    setCheckResult(null);
    try {
      const result = await window.electronAPI.extensionPlugins.checkUpdates();
      setCheckResult(
        result.checked === 0
          ? t('No plugins installed from GitHub to check')
          : result.available > 0
            ? t('{{count}} update(s) available', { count: result.available })
            : t('All plugins are up to date')
      );
    } finally {
      setChecking(false);
    }
  };

  const commit = async () => {
    if (!preview) return;
    const committedPreview = preview;
    const origin = previewOrigin;
    setBusy(true);
    const result = await window.electronAPI.extensionPlugins.commit(committedPreview.token);
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? t('Install failed'));
    } else {
      setUrl('');
      // 扩大授权的更新只是暂存待授权：Main 会发「需要授权」通知，这里不报已安装
      if (!committedPreview.existingVersion || !committedPreview.expands) {
        const enabled = committedPreview.existingVersion
          ? { ok: true }
          : await window.electronAPI.extensionPlugins.setEnabled(committedPreview.id, true);
        addToast({
          type: enabled.ok ? 'success' : 'warning',
          title: t('{{name}} installed', { name: committedPreview.name }),
          description: enabled.ok ? undefined : enabled.error,
        });
      }
      if (origin === 'installed') {
        setSelectedPluginId(committedPreview.id);
        setInstalledTab('overview');
      }
      void refresh();
    }
    setPreview(null);
    setPreviewOrigin('installed');
  };

  const discard = () => {
    if (preview) void window.electronAPI.extensionPlugins.discard(preview.token);
    setPreview(null);
    setPreviewOrigin('installed');
  };

  const switchMode = (next: PluginWorkspaceMode) => {
    if (next === mode) return;
    if (mode === 'market') {
      if (busy) return;
      invalidateMarketStaging();
    }
    setError(null);
    setMode(next);
    setMobileDetail(false);
  };

  const resolvedSelectedId = resolveSelectedId(shownPlugins, selectedPluginId);
  const selectedPlugin = resolvedSelectedId
    ? (shownPlugins.find((item) => item.id === resolvedSelectedId) ?? null)
    : null;
  const selectedHasExternalPage = Boolean(
    selectedPlugin &&
      selectedPlugin.state === 'enabled' &&
      selectedPlugin.settingsPage !== undefined &&
      onOpenSettingsPage !== undefined
  );
  const inspector = resolveInspectorState({
    mode,
    preview,
    previewOrigin,
    selectedPlugin,
    tab: installedTab,
    hasExternalSettingsPage: selectedHasExternalPage,
  });
  const installedKey = plugins
    .map((p) => `${p.id}@${p.version}${p.pendingVersion ? `>${p.pendingVersion}` : ''}`)
    .join(',');
  const mobileShowDetail = mobileDetail || preview !== null;

  const renderInstalledInspector = () => {
    switch (inspector.kind) {
      case 'install-preview':
        return (
          <InstallPreviewPane
            preview={inspector.preview}
            busy={busy}
            onCancel={discard}
            onConfirm={() => void commit()}
          />
        );
      case 'installed':
        return (
          <InstalledPluginInspector
            key={inspector.plugin.id}
            plugin={inspector.plugin}
            tab={inspector.tab}
            themeErrors={themeErrors[inspector.plugin.id]}
            busy={busy}
            downloading={downloading}
            onTabChange={setInstalledTab}
            onUpdate={() =>
              void restage(inspector.plugin.id, inspector.plugin.source?.kind !== 'url')
            }
            onReinstall={() => void restage(inspector.plugin.id)}
            onOpenSettingsPage={onOpenSettingsPage}
            onMobileBack={() => setMobileDetail(false)}
          />
        );
      case 'empty-installed':
        return (
          <div className="flex flex-1 items-center justify-center p-8">
            {plugins.length > 0 ? (
              <SettingsEmptyState
                icon={Puzzle}
                title={t('No matching plugins')}
                actions={
                  <SettingsButton variant="ghost" onClick={() => setInstalledQuery('')}>
                    {t('Clear search')}
                  </SettingsButton>
                }
              />
            ) : (
              <SettingsEmptyState
                icon={Puzzle}
                title={t('No Enso plugins installed')}
                description={t(
                  'Browse the marketplace or install from a GitHub URL, folder or zip.'
                )}
                actions={
                  <>
                    <SettingsButton variant="default" onClick={() => switchMode('market')}>
                      <Store className="size-3.5" />
                      {t('Browse marketplace')}
                    </SettingsButton>
                    <SettingsButton
                      disabled={!canCreatePlugin}
                      onClick={() => void openNewPluginConversation(t(PLUGIN_CREATE_PROMPT_KEY))}
                    >
                      <PackagePlus className="size-3.5" />
                      {t('New plugin')}
                    </SettingsButton>
                  </>
                }
              />
            )}
          </div>
        );
      case 'market':
        return null;
      default: {
        const _exhaustive: never = inspector;
        return _exhaustive;
      }
    }
  };

  return (
    <SettingsPage
      fullBleed
      rowId="plugins.enso"
      title={t('Enso plugins')}
      badge={<NewSessionBadge />}
      description={t(
        'Installing a plugin lets it run code on this machine. Review what it asks for before confirming.'
      )}
      actions={
        <>
          <div
            data-settings-row="plugins.installUrl"
            className="flex flex-wrap items-center gap-1.5"
          >
            <InputGroup className="w-[196px] transition-[width] duration-150 focus-within:w-[248px] sm:w-[216px]">
              <InputGroupAddon>
                <Link2 className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                ref={urlInputRef}
                size="sm"
                value={url}
                placeholder={t('https://github.com/owner/repo')}
                onChange={(event) => setUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void stageUrl();
                }}
              />
            </InputGroup>
            <SettingsButton
              disabled={busy || downloading || url.trim() === ''}
              onClick={() => void stageUrl()}
            >
              {downloading ? <Spinner /> : t('Install from URL')}
            </SettingsButton>
          </div>
          <div className="hidden h-4 w-px bg-border/60 sm:block" />
          <div className="flex items-center gap-0.5">
            <SettingsButton
              size="icon"
              variant="ghost"
              disabled={busy || downloading}
              aria-label={t('Install from folder')}
              title={t('Install from folder')}
              onClick={() => void stage('dir')}
            >
              <FolderOpen className="size-4" />
            </SettingsButton>
            <SettingsButton
              size="icon"
              variant="ghost"
              disabled={busy || downloading}
              aria-label={t('Install from zip')}
              title={t('Install from zip')}
              onClick={() => void stage('zip')}
            >
              <Package className="size-4" />
            </SettingsButton>
            {plugins.length > 0 && (
              <SettingsButton
                size="icon"
                variant="ghost"
                disabled={checking}
                aria-label={t('Check for updates')}
                title={t('Check for updates')}
                onClick={() => void checkUpdates()}
              >
                {checking ? <Spinner /> : <RefreshCw className="size-4" />}
              </SettingsButton>
            )}
          </div>
          <SettingsButton
            disabled={!canCreatePlugin}
            onClick={() => void openNewPluginConversation(t(PLUGIN_CREATE_PROMPT_KEY))}
          >
            <PackagePlus className="size-3.5" />
            {t('New plugin')}
          </SettingsButton>
        </>
      }
    >
      {notice && (
        <RegistryNoticeBanner
          notice={notice}
          remote={Boolean(window.electronAPI.remote)}
          onDismiss={() =>
            void window.electronAPI.extensionPlugins
              .dismissRegistryNotice()
              .then(() => setNotice(null))
              .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
          }
        />
      )}
      {checkResult && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-border/50 border-b bg-muted/30 px-6 py-2 text-[12px] text-muted-foreground max-sm:px-4">
          <span>{checkResult}</span>
          <button
            type="button"
            aria-label={t('Close')}
            onClick={() => setCheckResult(null)}
            className="text-muted-foreground/70 transition-colors hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
      {error && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-destructive/20 border-b bg-destructive/6 px-6 py-2 text-[12px] text-destructive max-sm:px-4">
          <span>{error}</span>
          <button
            type="button"
            aria-label={t('Close')}
            onClick={() => setError(null)}
            className="text-destructive/70 transition-colors hover:text-destructive"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[296px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
        <div
          className={cn(
            'shrink-0 border-border/60 border-b bg-muted/20 px-3 py-2.5 md:col-start-1 md:row-start-1 md:border-r',
            mobileShowDetail && 'max-md:hidden'
          )}
        >
          <SettingsSegmented
            fullWidth
            value={mode}
            onValueChange={switchMode}
            aria-label={t('Workspace view')}
            options={[
              {
                value: 'installed',
                label:
                  plugins.length > 0
                    ? t('Installed ({{count}})', { count: plugins.length })
                    : t('Installed'),
                dot: attentionCount > 0,
              },
              {
                value: 'market',
                label: t('Marketplace'),
              },
            ]}
          />
        </div>

        {mode === 'market' ? (
          <MarketSplitBody
            installedKey={installedKey}
            initialQuery={marketQuery}
            disabled={busy || downloading}
            preview={preview}
            busy={busy}
            mobileShowDetail={mobileShowDetail}
            onSelectMobileDetail={() => setMobileDetail(true)}
            onMobileBack={() => setMobileDetail(false)}
            onInstall={(id) => void restage(id, true, true)}
            onCancelPreview={discard}
            onConfirmPreview={() => void commit()}
          />
        ) : (
          <>
            <div
              className={cn(
                'flex min-h-0 flex-col bg-muted/20 md:col-start-1 md:row-start-2 md:border-border/60 md:border-r',
                mobileShowDetail && 'max-md:hidden'
              )}
            >
              {plugins.length > 0 && (
                <div className="shrink-0 space-y-2 border-border/50 border-b px-3 py-2.5">
                  <SettingsSearch
                    value={installedQuery}
                    onValueChange={setInstalledQuery}
                    placeholder={t('Filter installed plugins')}
                  />
                  <div className="flex items-center justify-between gap-1.5">
                    <SettingsSegmented
                      value={sortChoice.key}
                      onValueChange={(key) => changeSort(withSortKey(sortChoice, key))}
                      aria-label={t('Sort plugins by')}
                      options={[
                        { value: 'name', label: t('Name') },
                        { value: 'installed', label: t('Install time') },
                        { value: 'state', label: t('Enabled state') },
                      ]}
                    />
                    <SettingsButton
                      size="icon"
                      variant="ghost"
                      className="size-7 shrink-0"
                      aria-label={sortDirectionLabel}
                      title={sortDirectionLabel}
                      onClick={() => changeSort(toggleSortDirection(sortChoice))}
                    >
                      {sortChoice.direction === 'asc' ? (
                        <ArrowUp className="size-3.5" />
                      ) : (
                        <ArrowDown className="size-3.5" />
                      )}
                    </SettingsButton>
                  </div>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
                <SettingsSection
                  bare
                  flush
                  srOnlyTitle
                  rowId="plugins.installed"
                  title={t('Installed plugins')}
                >
                  {plugins.length === 0 ? null : shownPlugins.length === 0 ? (
                    <p className="px-2.5 py-6 text-center text-[12px] text-muted-foreground">
                      {t('No matching plugins')}
                    </p>
                  ) : (
                    <div className="space-y-0.5">
                      {shownPlugins.map((plugin) => (
                        <InstalledPluginListItem
                          key={plugin.id}
                          plugin={plugin}
                          selected={resolvedSelectedId === plugin.id && preview === null}
                          onSelect={() => {
                            if (preview) discard();
                            setSelectedPluginId(plugin.id);
                            setMobileDetail(true);
                          }}
                        />
                      ))}
                    </div>
                  )}
                </SettingsSection>
              </div>

              <div className="shrink-0 border-border/60 border-t">
                <SettingsRow
                  compact
                  rowId="plugins.update-plugins-automatically"
                  label={t('Update plugins automatically')}
                  description={t(
                    'Marketplace updates that do not ask for new permissions install on their own.'
                  )}
                >
                  <SettingsSwitch
                    checked={pluginAutoUpdate}
                    onCheckedChange={setPluginAutoUpdate}
                  />
                </SettingsRow>
              </div>
            </div>

            <div
              className={cn(
                'flex min-h-0 flex-col overflow-hidden bg-background md:col-start-2 md:row-span-2 md:row-start-1',
                !mobileShowDetail && 'max-md:hidden'
              )}
            >
              {renderInstalledInspector()}
            </div>
          </>
        )}
      </div>
    </SettingsPage>
  );
}
