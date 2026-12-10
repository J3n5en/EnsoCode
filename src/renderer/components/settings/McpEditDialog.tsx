import {
  type DiscoveredMcpServer,
  formatMcpHeaderLines,
  parseMcpHeaderLines,
  parseMcpImportJson,
} from '@shared/mcpConfig';
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_CONNECT_TIMEOUT_MS,
  MAX_MCP_CALL_TIMEOUT_SEC,
  MAX_MCP_CONNECT_TIMEOUT_SEC,
  parseMcpTimeoutSec,
} from '@shared/mcpTimeout';
import type { McpServerEntry, McpTransport } from '@shared/types';
import { MCP_TRANSPORTS } from '@shared/types/assets';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/i18n';
import { Z_INDEX } from '@/lib/z-index';
import { useSettingsStore } from '@/stores/settings';
import { CodeEditor } from './CodeEditor';
import { SettingsSaved } from './kit';

interface McpEditDialogProps {
  server: McpServerEntry | 'new' | null;
  onClose: () => void;
}

export type McpEditorMode = 'form' | 'json';

/** 外层自己画表单/JSON 标签时，经它切模式：改动会带过去，JSON 不合法时拒绝并返回 false */
export interface McpEditorModeControl {
  switchMode: (next: McpEditorMode) => boolean;
}

export interface McpServerEditorProps {
  server: McpServerEntry | 'new';
  initialMode?: McpEditorMode;
  modeControl?: React.Ref<McpEditorModeControl>;
  /** 有没有未保存改动；卸载时报 false */
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (serverId?: string) => void;
  onCancel?: () => void;
  dropdownZIndex?: number;
  editorHeightClassName?: string;
}

const parseLines = (text: string): string[] | undefined => {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : undefined;
};

const parseEnv = (text: string): Record<string, string> | undefined => {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return Object.keys(env).length > 0 ? env : undefined;
};

const formatEnv = (env?: Record<string, string>): string =>
  env
    ? Object.entries(env)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    : '';

const specFromDiscovered = (entry: DiscoveredMcpServer): Record<string, unknown> => {
  const spec: Record<string, unknown> = { type: entry.transport };
  if (entry.command) spec.command = entry.command;
  if (entry.args && entry.args.length > 0) spec.args = entry.args;
  if (entry.env && Object.keys(entry.env).length > 0) spec.env = entry.env;
  if (entry.url) spec.url = entry.url;
  if (entry.headers && Object.keys(entry.headers).length > 0) spec.headers = entry.headers;
  return spec;
};

const specFromServer = (server: McpServerEntry): Record<string, unknown> => {
  const spec: Record<string, unknown> = { type: server.transport };
  if (server.transport === 'stdio') {
    spec.command = server.command ?? '';
    if (server.args && server.args.length > 0) spec.args = server.args;
    if (server.env && Object.keys(server.env).length > 0) spec.env = server.env;
  } else {
    spec.url = server.url ?? '';
    if (server.headers && Object.keys(server.headers).length > 0) spec.headers = server.headers;
  }
  return spec;
};

/** 比较用：键排序、去掉空值，表单与 JSON 两种写法得出同一个形状 */
const canonicalSpec = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalSpec);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== '' && item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalSpec(item)])
    );
  }
  return value;
};

const formatServerJson = (server: McpServerEntry | 'new' | null): string =>
  server && server !== 'new' ? JSON.stringify(specFromServer(server), null, 2) : '';

function resolveAddedId(entries: readonly McpServerEntry[]): string | undefined {
  const ids = new Set(entries.map((entry) => entry.id));
  if (typeof useSettingsStore.getState === 'function') {
    const matched = useSettingsStore.getState().mcpServers.find((item) => ids.has(item.id));
    if (matched) return matched.id;
  }
  return entries[0]?.id;
}

function useMcpServerEditor({
  server,
  initialMode = 'form',
  onSaved,
  resetOnServerRefChange = false,
}: {
  server: McpServerEntry | 'new' | null;
  initialMode?: McpEditorMode;
  onSaved?: (serverId?: string) => void;
  resetOnServerRefChange?: boolean;
}) {
  const { t } = useI18n();
  const addMcpServers = useSettingsStore((state) => state.addMcpServers);
  const updateMcpServer = useSettingsStore((state) => state.updateMcpServer);
  const creating = server === 'new';
  const base = server && server !== 'new' ? server : null;

  const [mode, setMode] = React.useState<McpEditorMode>(initialMode);

  const [name, setName] = React.useState(() => base?.name ?? '');
  const [description, setDescription] = React.useState(() => base?.description ?? '');
  const [oauthClientName, setOauthClientName] = React.useState(() => base?.oauthClientName ?? '');
  const [oauthMetadataUrl, setOauthMetadataUrl] = React.useState(
    () => base?.oauthMetadataUrl ?? ''
  );
  const [transport, setTransport] = React.useState<McpTransport>(() => base?.transport ?? 'stdio');
  const [command, setCommand] = React.useState(() => base?.command ?? '');
  const [argsText, setArgsText] = React.useState(() => (base?.args ?? []).join('\n'));
  const [envText, setEnvText] = React.useState(() => formatEnv(base?.env));
  const [url, setUrl] = React.useState(() => base?.url ?? '');
  const [headersText, setHeadersText] = React.useState(() => formatMcpHeaderLines(base?.headers));
  const [connectTimeout, setConnectTimeout] = React.useState(
    () => base?.connectTimeoutSec?.toString() ?? ''
  );
  const [callTimeout, setCallTimeout] = React.useState(
    () => base?.callTimeoutSec?.toString() ?? ''
  );
  const [jsonText, setJsonText] = React.useState(() => formatServerJson(server));
  const [jsonEpoch, setJsonEpoch] = React.useState(0);
  const [error, setError] = React.useState<string | null>(null);
  const [savedFlash, setSavedFlash] = React.useState(false);
  const savedTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  React.useEffect(() => () => clearTimeout(savedTimerRef.current), []);

  const flashSaved = () => {
    setSavedFlash(true);
    clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSavedFlash(false), 1500);
  };

  const resetKey = resetOnServerRefChange
    ? server
    : server === null
      ? null
      : server === 'new'
        ? 'new'
        : server.id;
  const prevResetKey = React.useRef(resetKey);

  React.useEffect(() => {
    if (prevResetKey.current === resetKey) return;
    prevResetKey.current = resetKey;
    if (!server) return;
    const nextBase = server === 'new' ? null : server;
    setMode(initialMode);
    setName(nextBase?.name ?? '');
    setDescription(nextBase?.description ?? '');
    setOauthClientName(nextBase?.oauthClientName ?? '');
    setOauthMetadataUrl(nextBase?.oauthMetadataUrl ?? '');
    setTransport(nextBase?.transport ?? 'stdio');
    setCommand(nextBase?.command ?? '');
    setArgsText((nextBase?.args ?? []).join('\n'));
    setEnvText(formatEnv(nextBase?.env));
    setUrl(nextBase?.url ?? '');
    setHeadersText(formatMcpHeaderLines(nextBase?.headers));
    setConnectTimeout(nextBase?.connectTimeoutSec?.toString() ?? '');
    setCallTimeout(nextBase?.callTimeoutSec?.toString() ?? '');
    setJsonText(formatServerJson(server));
    setJsonEpoch((n) => n + 1);
    setError(null);
    setSavedFlash(false);
  }, [resetKey, server, initialMode]);

  const serverOptionsFor = (targetTransport: McpTransport) => ({
    description: description.trim() || undefined,
    oauthClientName: (targetTransport !== 'stdio' && oauthClientName.trim()) || undefined,
    oauthMetadataUrl: (targetTransport !== 'stdio' && oauthMetadataUrl.trim()) || undefined,
    connectTimeoutSec: parseMcpTimeoutSec(connectTimeout, MAX_MCP_CONNECT_TIMEOUT_SEC),
    callTimeoutSec: parseMcpTimeoutSec(callTimeout, MAX_MCP_CALL_TIMEOUT_SEC),
  });

  const applyDiscovered = (entry: DiscoveredMcpServer) => {
    setName(entry.name);
    setTransport(entry.transport);
    setCommand(entry.command ?? '');
    setArgsText((entry.args ?? []).join('\n'));
    setEnvText(formatEnv(entry.env && Object.keys(entry.env).length > 0 ? entry.env : undefined));
    setUrl(entry.url ?? '');
    setHeadersText(formatMcpHeaderLines(entry.headers));
  };

  const formToJson = (): string => {
    const spec: Record<string, unknown> = { type: transport };
    if (transport === 'stdio') {
      spec.command = command.trim();
      const args = parseLines(argsText);
      if (args) spec.args = args;
      const env = parseEnv(envText);
      if (env) spec.env = env;
    } else {
      spec.url = url.trim();
      const headers = parseMcpHeaderLines(headersText);
      if (headers) spec.headers = headers;
    }
    return JSON.stringify(spec, null, 2);
  };

  const toPayload = (entry: DiscoveredMcpServer, nameOverride?: string) => {
    const nextName = (nameOverride ?? entry.name).trim();
    const env = entry.env && Object.keys(entry.env).length > 0 ? entry.env : undefined;
    const args = entry.args && entry.args.length > 0 ? entry.args : undefined;
    return entry.transport === 'stdio'
      ? {
          name: nextName,
          transport: entry.transport,
          command: (entry.command ?? '').trim(),
          args,
          env,
          url: undefined,
          headers: undefined,
          ...serverOptionsFor(entry.transport),
        }
      : {
          name: nextName,
          transport: entry.transport,
          url: (entry.url ?? '').trim(),
          headers:
            entry.headers && Object.keys(entry.headers).length > 0 ? entry.headers : undefined,
          command: undefined,
          args: undefined,
          env: undefined,
          ...serverOptionsFor(entry.transport),
        };
  };

  const importError = (kind: 'invalid-json' | 'empty') =>
    kind === 'invalid-json' ? t('Invalid JSON') : t('No MCP servers found in JSON');

  /** 换模式时把未保存的改动转过去；JSON 不合法或不止一台服务器时留在 JSON 并返回 false */
  const switchMode = (next: McpEditorMode): boolean => {
    if (next === mode) return true;
    if (next === 'json') {
      setJsonText(formToJson());
      setJsonEpoch((n) => n + 1);
      setError(null);
      setMode('json');
      return true;
    }
    const parsed = parseMcpImportJson(jsonText);
    if (!parsed.ok) {
      if (parsed.error === 'invalid-json' && jsonText.trim()) {
        setError(importError(parsed.error));
        return false;
      }
      setError(null);
      setMode('form');
      return true;
    }
    if (parsed.servers.length !== 1) {
      setError(t('JSON must describe a single MCP server to switch to the form'));
      return false;
    }
    const entry = parsed.servers[0];
    applyDiscovered({ ...entry, name: name.trim() || entry.name });
    setError(null);
    setMode('form');
    return true;
  };

  const formatJson = () => {
    const parsed = parseMcpImportJson(jsonText);
    if (!parsed.ok) {
      setError(importError(parsed.error));
      return;
    }
    if (parsed.servers.length === 1) {
      const [entry] = parsed.servers;
      setJsonText(JSON.stringify(specFromDiscovered(entry), null, 2));
      setJsonEpoch((n) => n + 1);
      if (!name.trim()) setName(entry.name);
    } else {
      setJsonText(
        JSON.stringify(
          {
            mcpServers: Object.fromEntries(
              parsed.servers.map((entry) => [entry.name, specFromDiscovered(entry)])
            ),
          },
          null,
          2
        )
      );
      setJsonEpoch((n) => n + 1);
    }
    setError(null);
  };

  // 与打开时的服务器比：表单、JSON 两种模式都换算成同一形状，只切模式不算改动
  const fieldsKey = [
    name,
    description,
    oauthClientName,
    oauthMetadataUrl,
    connectTimeout,
    callTimeout,
  ].map((value) => value.trim());
  const baseFieldsKey = [
    base?.name ?? '',
    base?.description ?? '',
    base?.oauthClientName ?? '',
    base?.oauthMetadataUrl ?? '',
    base?.connectTimeoutSec?.toString() ?? '',
    base?.callTimeoutSec?.toString() ?? '',
  ].map((value) => value.trim());
  const draftSpec = (): unknown => {
    if (mode === 'form') return canonicalSpec(JSON.parse(formToJson()));
    if (!jsonText.trim()) return canonicalSpec({ type: 'stdio' });
    const parsed = parseMcpImportJson(jsonText);
    return parsed.ok && parsed.servers.length === 1
      ? canonicalSpec(specFromDiscovered(parsed.servers[0]))
      : { raw: jsonText };
  };
  const isDirty =
    JSON.stringify([fieldsKey, draftSpec()]) !==
    JSON.stringify([baseFieldsKey, canonicalSpec(base ? specFromServer(base) : { type: 'stdio' })]);

  const formCanSave =
    Boolean(name.trim()) && (transport === 'stdio' ? Boolean(command.trim()) : Boolean(url.trim()));
  const canSave = mode === 'json' ? Boolean(jsonText.trim()) : formCanSave;

  const handleSave = () => {
    if (!server || !canSave) return;

    if (mode === 'json') {
      const parsed = parseMcpImportJson(jsonText);
      if (!parsed.ok) {
        setError(importError(parsed.error));
        return;
      }
      if (!creating && parsed.servers.length !== 1) {
        setError(t('JSON must describe a single MCP server'));
        return;
      }
      if (creating) {
        const single = parsed.servers.length === 1;
        const entries: McpServerEntry[] = parsed.servers.map((entry) => ({
          ...toPayload(entry, single && name.trim() ? name : entry.name),
          ...(single ? {} : { description: undefined }),
          id: crypto.randomUUID(),
          source: 'Manual',
          enabled: true,
        }));
        const added = addMcpServers(entries);
        if (added === 0) {
          setError(t('This MCP server already exists'));
          return;
        }
        setError(null);
        onSaved?.(resolveAddedId(entries));
        return;
      }
      updateMcpServer(
        server.id,
        toPayload(parsed.servers[0], name.trim() || parsed.servers[0].name)
      );
      setError(null);
      flashSaved();
      onSaved?.(server.id);
      return;
    }

    const data =
      transport === 'stdio'
        ? {
            name: name.trim(),
            transport,
            command: command.trim(),
            args: parseLines(argsText),
            env: parseEnv(envText),
            url: undefined,
            headers: undefined,
            ...serverOptionsFor(transport),
          }
        : {
            name: name.trim(),
            transport,
            url: url.trim(),
            headers: parseMcpHeaderLines(headersText),
            command: undefined,
            args: undefined,
            env: undefined,
            ...serverOptionsFor(transport),
          };

    if (creating) {
      const entry: McpServerEntry = {
        ...data,
        id: crypto.randomUUID(),
        source: 'Manual',
        enabled: true,
      };
      const added = addMcpServers([entry]);
      if (added === 0) {
        setError(t('This MCP server already exists'));
        return;
      }
      setError(null);
      onSaved?.(resolveAddedId([entry]));
      return;
    }
    updateMcpServer(server.id, data);
    setError(null);
    flashSaved();
    onSaved?.(server.id);
  };

  return {
    creating,
    mode,
    name,
    setName,
    description,
    setDescription,
    oauthClientName,
    setOauthClientName,
    oauthMetadataUrl,
    setOauthMetadataUrl,
    transport,
    setTransport,
    command,
    setCommand,
    argsText,
    setArgsText,
    envText,
    setEnvText,
    url,
    setUrl,
    headersText,
    setHeadersText,
    connectTimeout,
    setConnectTimeout,
    callTimeout,
    setCallTimeout,
    jsonText,
    setJsonText,
    jsonEpoch,
    error,
    savedFlash,
    canSave,
    isDirty,
    switchMode,
    formatJson,
    handleSave,
  };
}

type EditorController = ReturnType<typeof useMcpServerEditor>;

function McpServerEditorFields({
  editor,
  showModeTabs,
  dropdownZIndex,
  editorHeightClassName,
}: {
  editor: EditorController;
  showModeTabs: boolean;
  dropdownZIndex?: number;
  editorHeightClassName?: string;
}) {
  const { t } = useI18n();

  return (
    <div className="space-y-4">
      {showModeTabs && (
        <Tabs
          value={editor.mode}
          onValueChange={(value) => editor.switchMode(value as McpEditorMode)}
        >
          <TabsList>
            <TabsTab value="form">{t('Form')}</TabsTab>
            <TabsTab value="json">{t('JSON')}</TabsTab>
          </TabsList>
        </Tabs>
      )}

      <Field>
        <FieldLabel>{t('Name')}</FieldLabel>
        <Input value={editor.name} onChange={(e) => editor.setName(e.target.value)} />
      </Field>
      <Field>
        <FieldLabel>{t('Description (optional)')}</FieldLabel>
        <Input
          value={editor.description}
          onChange={(e) => editor.setDescription(e.target.value)}
          placeholder={t('One line telling the model what this server is for')}
        />
      </Field>

      {editor.mode === 'json' ? (
        <Field>
          <div className="flex w-full items-center justify-between">
            <FieldLabel>{t('JSON configuration')}</FieldLabel>
            <Button variant="ghost" size="sm" className="h-7 px-2" onClick={editor.formatJson}>
              {t('Format')}
            </Button>
          </div>
          <CodeEditor
            fileName="mcp.json"
            value={editor.jsonText}
            epoch={editor.jsonEpoch}
            onChange={editor.setJsonText}
            className={editorHeightClassName}
          />
          <p className="text-muted-foreground text-xs">
            {t('Paste a server object or mcpServers JSON from Cursor / Claude Desktop')}
          </p>
        </Field>
      ) : (
        <>
          <Field>
            <FieldLabel>{t('Transport')}</FieldLabel>
            <Select
              items={MCP_TRANSPORTS.map((kind) => ({ value: kind, label: kind }))}
              value={editor.transport}
              onValueChange={(v) => editor.setTransport(v as McpTransport)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup zIndex={dropdownZIndex}>
                {MCP_TRANSPORTS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {kind}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>

          {editor.transport === 'stdio' ? (
            <>
              <Field>
                <FieldLabel>{t('Command')}</FieldLabel>
                <Input
                  value={editor.command}
                  onChange={(e) => editor.setCommand(e.target.value)}
                  placeholder="npx"
                  className="font-mono text-xs"
                />
              </Field>
              <Field>
                <FieldLabel>{t('Arguments (one per line)')}</FieldLabel>
                <Textarea
                  value={editor.argsText}
                  onChange={(e) => editor.setArgsText(e.target.value)}
                  rows={3}
                  className="font-mono text-xs"
                />
              </Field>
              <Field>
                <FieldLabel>{t('Environment variables (KEY=VALUE, one per line)')}</FieldLabel>
                <Textarea
                  value={editor.envText}
                  onChange={(e) => editor.setEnvText(e.target.value)}
                  rows={3}
                  className="font-mono text-xs"
                />
              </Field>
            </>
          ) : (
            <>
              <Field>
                <FieldLabel>{t('URL')}</FieldLabel>
                <Input
                  value={editor.url}
                  onChange={(e) => editor.setUrl(e.target.value)}
                  placeholder="https://..."
                  className="font-mono text-xs"
                />
              </Field>
              <Field>
                <FieldLabel>{t('Headers (Name: value, one per line)')}</FieldLabel>
                <Textarea
                  value={editor.headersText}
                  onChange={(e) => editor.setHeadersText(e.target.value)}
                  rows={2}
                  placeholder="Authorization: Bearer <token>"
                  className="font-mono text-xs"
                />
              </Field>
              <Field>
                <FieldLabel>{t('OAuth client name (optional)')}</FieldLabel>
                <Input
                  value={editor.oauthClientName}
                  onChange={(e) => editor.setOauthClientName(e.target.value)}
                  placeholder={t('For servers that only accept known OAuth clients')}
                />
              </Field>
              <Field>
                <FieldLabel>{t('OAuth authorization server metadata URL (optional)')}</FieldLabel>
                <Input
                  value={editor.oauthMetadataUrl}
                  onChange={(e) => editor.setOauthMetadataUrl(e.target.value)}
                  placeholder={t(
                    'Use when the server advertises a wrong authorization server or none'
                  )}
                  className="font-mono text-xs"
                />
              </Field>
            </>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel>{t('Connection timeout (seconds)')}</FieldLabel>
              <Input
                inputMode="numeric"
                value={editor.connectTimeout}
                onChange={(e) => editor.setConnectTimeout(e.target.value)}
                placeholder={String(DEFAULT_MCP_CONNECT_TIMEOUT_MS / 1000)}
              />
            </Field>
            <Field>
              <FieldLabel>{t('Tool call timeout (seconds)')}</FieldLabel>
              <Input
                inputMode="numeric"
                value={editor.callTimeout}
                onChange={(e) => editor.setCallTimeout(e.target.value)}
                placeholder={String(DEFAULT_MCP_CALL_TIMEOUT_MS / 1000)}
              />
            </Field>
          </div>
        </>
      )}

      {editor.error && (
        <p key={editor.error} className="t-shake-in text-destructive text-xs">
          {editor.error}
        </p>
      )}
    </div>
  );
}

export function McpServerEditor({
  server,
  initialMode,
  modeControl,
  onDirtyChange,
  onSaved,
  onCancel,
  dropdownZIndex,
  editorHeightClassName = 'h-72',
}: McpServerEditorProps) {
  const { t } = useI18n();
  const editor = useMcpServerEditor({
    server,
    initialMode,
    onSaved,
  });
  React.useImperativeHandle(modeControl, () => ({ switchMode: editor.switchMode }));
  React.useEffect(() => {
    onDirtyChange?.(editor.isDirty);
    return () => onDirtyChange?.(false);
  }, [editor.isDirty, onDirtyChange]);

  return (
    <div className="space-y-5">
      <McpServerEditorFields
        editor={editor}
        showModeTabs={modeControl === undefined}
        dropdownZIndex={dropdownZIndex}
        editorHeightClassName={editorHeightClassName}
      />
      <div className="flex items-center gap-2 pt-1">
        <Button size="sm" disabled={!editor.canSave} onClick={editor.handleSave}>
          {t('Save')}
        </Button>
        {onCancel && (
          <Button variant="outline" size="sm" onClick={onCancel}>
            {t('Cancel')}
          </Button>
        )}
        {editor.savedFlash && <SettingsSaved />}
      </div>
    </div>
  );
}

export function McpEditDialog({ server, onClose }: McpEditDialogProps) {
  const { t } = useI18n();
  const editor = useMcpServerEditor({
    server,
    onSaved: () => onClose(),
    resetOnServerRefChange: true,
  });

  return (
    <Dialog open={server !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{editor.creating ? t('Add MCP Server') : t('Edit MCP Server')}</DialogTitle>
        </DialogHeader>

        <DialogPanel>
          <McpServerEditorFields
            editor={editor}
            showModeTabs
            dropdownZIndex={Z_INDEX.DROPDOWN_IN_MODAL}
          />
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button size="sm" disabled={!editor.canSave} onClick={editor.handleSave}>
            {t('Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
