import type { ApprovalMode } from '../types/agentConstants';
import { ensoProxiedTool } from './hostTools';
import { projectToolName } from './tools';
import type {
  AgyPermissionOption,
  AgyPermissionRequest,
  PermissionAction,
  PermissionResponse,
  UserPermissionDecision,
} from './types';

const EDIT_KINDS = new Set(['edit', 'delete', 'move']);
const COMMAND_TOOLS = new Set(['run_command', 'bash', 'shell', 'execute']);
const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'patch_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'move_file',
  'rename_file',
]);
const ENSO_MCP_TITLE = /^Run mcp_enso_(?<tool>[A-Za-z0-9_-]+)\??$/;
const ENSO_MCP_NAME = /^mcp_enso_(?<tool>[A-Za-z0-9_-]+)$/;
const GENERIC_MCP_TITLE = /^Run (?<name>mcp_[A-Za-z0-9_-]+)\??$/;
const DESTRUCTIVE_TOOL_NAME =
  /(^|[_-])(delete|remove|destroy|drop|purge|wipe|truncate|kill|terminate|uninstall|reset|force[_-]?push)([_-]|$)/i;
const SECRET_BASENAME =
  /^(\.env(\.(?!(example|sample|template|dist|defaults)$)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|credentials\.json|oauth-accounts\.json|secrets?\.(json|ya?ml|env)|[\w.-]+\.(pem|key|p12|pfx|keystore|jks))$/i;
const SECRET_PATH_SEGMENT =
  /(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|pi-agent\/auth\.json)(\/|$)/i;
const SHELL_META = /[;&|`$<>()\r\n]/;
const UNSAFE_BINARIES = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'sudo',
  'su',
  'doas',
  'chmod',
  'chown',
  'chgrp',
  'dd',
  'mkfs',
  'fdisk',
  'diskutil',
  'parted',
  'mount',
  'umount',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'kill',
  'pkill',
  'killall',
  'mv',
  'curl',
  'wget',
  'scp',
  'rsync',
  'ssh',
  'nc',
  'ncat',
  'eval',
  'exec',
  'xargs',
  'env',
  'bash',
  'sh',
  'zsh',
  'fish',
  'cmd',
  'powershell',
  'pwsh',
]);
const UNSAFE_COMMAND_PATTERN =
  /^(?:git\s+(?:push|reset|clean|rebase|filter-branch|filter-repo|checkout\s+--|branch\s+-D)|(?:npm|pnpm|yarn|cargo)\s+publish|docker\s+(?:rm|rmi|system\s+prune)|kubectl\s+delete|terraform\s+(?:destroy|apply))\b/i;

function optionByKind(
  options: readonly AgyPermissionOption[],
  kind: string
): AgyPermissionOption | undefined {
  return options.find((option) => option.kind === kind);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizePath(value: string): string {
  const replaced = value.trim().replace(/\\/g, '/');
  if (!replaced) return '';
  const hasLeadingSlash = replaced.startsWith('/');
  const drive = /^[A-Za-z]:\//.test(replaced) ? replaced.slice(0, 2) : '';
  const body = drive ? replaced.slice(2) : replaced;
  const segments: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments.at(-1) !== '..') segments.pop();
      else if (!hasLeadingSlash && !drive) segments.push('..');
      continue;
    }
    segments.push(part);
  }
  const joined = segments.join('/');
  if (drive) return `${drive}/${joined}`;
  return hasLeadingSlash ? `/${joined}` : joined;
}

function isSecretPath(target: string): boolean {
  const normalized = normalizePath(target);
  if (!normalized) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return SECRET_BASENAME.test(base) || SECRET_PATH_SEGMENT.test(normalized);
}

function pathsOf(request: AgyPermissionRequest): string[] {
  const raw = record(request.toolCall.rawInput);
  if (!raw) return [];
  const paths: string[] = [];
  for (const key of ['path', 'Path', 'absolute_path', 'file_path', 'target', 'TargetFile']) {
    if (typeof raw[key] === 'string') paths.push(raw[key]);
  }
  if (Array.isArray(raw.paths)) {
    for (const item of raw.paths) {
      if (typeof item === 'string') paths.push(item);
    }
  }
  return paths;
}

function insideWorkspace(target: string, root: string): boolean {
  const normalizedTarget = normalizePath(target);
  const normalizedRoot = normalizePath(root);
  if (!normalizedTarget || !normalizedRoot) return false;
  if (normalizedRoot === '/') return normalizedTarget.startsWith('/');
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
}

function isWorkspaceEdit(request: AgyPermissionRequest, workspaceRoot: string): boolean {
  const kind = request.toolCall.kind ?? '';
  if (!EDIT_KINDS.has(kind)) return false;
  const paths = pathsOf(request);
  return paths.length > 0 && paths.every((target) => insideWorkspace(target, workspaceRoot));
}

function isUnsafeCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_META.test(trimmed)) return true;
  const tokens = trimmed.split(/\s+/);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? '')) {
    index += 1;
  }
  const rest = tokens.slice(index);
  if (rest.length === 0) return true;
  const first = (rest[0] ?? '').replace(/^.*\//, '').toLowerCase();
  if (UNSAFE_BINARIES.has(first)) return true;
  return UNSAFE_COMMAND_PATTERN.test(rest.join(' '));
}

function selectAllow(
  options: readonly AgyPermissionOption[],
  preferAlways: boolean
): string | undefined {
  const once = optionByKind(options, 'allow_once');
  const always = optionByKind(options, 'allow_always');
  if (preferAlways) return always?.optionId ?? once?.optionId;
  return once?.optionId ?? always?.optionId;
}

/**
 * agy 调我们 Host MCP 上的哪个工具：卡片名 `mcp_enso_<tool>` 或 title `Run mcp_enso_<tool>`；
 * 经 call_mcp_tool 转调时 title 是 `MCP Tool <tool>`，rawInput 指名 enso 和同名工具。
 */
function ensoMcpTool(request: AgyPermissionRequest): string | undefined {
  const { name, title, rawInput } = request.toolCall;
  if (/^MCP Tool /.test(title?.trim() ?? '')) return ensoProxiedTool(request.toolCall);
  if (typeof record(rawInput)?.CommandLine === 'string') return undefined;
  if (name) return ENSO_MCP_NAME.exec(name)?.groups?.tool;
  return ENSO_MCP_TITLE.exec(title?.trim() ?? '')?.groups?.tool;
}

/**
 * 计算本次权限请求可否记入 EnsoCode 内存级「本会话允许」集合，以及对应的作用域键。
 * 破坏性操作、越界写入、敏感凭据文件、带 shell 拼接/高危命令一律返回 undefined（仅当次放行，不记入会话白名单）。
 */
export function sessionPermissionKey(
  request: AgyPermissionRequest,
  workspaceRoot: string
): string | undefined {
  const kind = request.toolCall.kind ?? '';
  if (kind === 'delete') return undefined;
  const raw = record(request.toolCall.rawInput);
  const paths = pathsOf(request);
  if (paths.some(isSecretPath)) return undefined;

  const rawName = request.toolCall.name?.trim() ?? '';
  const normalizedName = rawName ? projectToolName(rawName) : '';
  const title = request.toolCall.title?.trim() ?? '';

  if (
    kind === 'execute' ||
    typeof raw?.CommandLine === 'string' ||
    typeof raw?.command === 'string' ||
    COMMAND_TOOLS.has(normalizedName)
  ) {
    const command =
      typeof raw?.CommandLine === 'string'
        ? raw.CommandLine
        : typeof raw?.command === 'string'
          ? raw.command
          : title;
    if (isUnsafeCommand(command)) return undefined;
    return `execute:${command.trim().replace(/\s+/g, ' ')}`;
  }

  if (kind === 'edit' || kind === 'move' || WRITE_TOOLS.has(normalizedName)) {
    if (paths.length === 0 || !paths.every((target) => insideWorkspace(target, workspaceRoot))) {
      return undefined;
    }
    const toolId = normalizedName || kind;
    if (!toolId || DESTRUCTIVE_TOOL_NAME.test(toolId)) return undefined;
    return `${kind || 'edit'}:${toolId}`;
  }

  if (normalizedName === 'call_mcp_tool' || /^MCP Tool /.test(title)) {
    const serverName =
      typeof raw?.ServerName === 'string'
        ? raw.ServerName.trim()
        : typeof raw?.serverName === 'string'
          ? raw.serverName.trim()
          : '';
    const toolName =
      typeof raw?.ToolName === 'string'
        ? raw.ToolName.trim()
        : typeof raw?.toolName === 'string'
          ? raw.toolName.trim()
          : '';
    if (!serverName || !toolName || DESTRUCTIVE_TOOL_NAME.test(toolName)) return undefined;
    return `mcp:${serverName}:${toolName}`;
  }

  if (normalizedName) {
    if (DESTRUCTIVE_TOOL_NAME.test(normalizedName)) return undefined;
    return `tool:${kind || 'other'}:${normalizedName}`;
  }

  const titledMcp = GENERIC_MCP_TITLE.exec(title)?.groups?.name;
  if (titledMcp && !DESTRUCTIVE_TOOL_NAME.test(titledMcp)) {
    return `tool:${kind || 'other'}:${titledMcp}`;
  }

  return undefined;
}

/**
 * 审批档位到 agy 答复。问人的档位不在这里选 option。
 * `ensoTools` 是本会话挂到 Host MCP 上的工具：Enso 执行时自己审批，所以 agy 这一层任何档位都放行。
 * `sessionAllowed` 是本会话内用户点过「本会话允许」的作用域：只以 `allow_once` 放行，绝不透传 `allow_always`。
 */
export function decidePermission(input: {
  approvalMode: ApprovalMode;
  request: AgyPermissionRequest;
  workspaceRoot: string;
  ensoTools?: readonly string[];
  sessionAllowed?: ReadonlySet<string>;
}): PermissionAction {
  const own = ensoMcpTool(input.request);
  if (own && input.ensoTools?.includes(own)) {
    const optionId = optionByKind(input.request.options, 'allow_once')?.optionId;
    if (optionId) return { kind: 'selected', optionId };
  }
  if (input.approvalMode === 'full') {
    const optionId = selectAllow(input.request.options, false);
    return optionId ? { kind: 'selected', optionId } : { kind: 'ask' };
  }
  if (input.approvalMode === 'auto-edits' && isWorkspaceEdit(input.request, input.workspaceRoot)) {
    const optionId = optionByKind(input.request.options, 'allow_once')?.optionId;
    return optionId ? { kind: 'selected', optionId } : { kind: 'ask' };
  }
  if (input.sessionAllowed && input.sessionAllowed.size > 0) {
    const scope = sessionPermissionKey(input.request, input.workspaceRoot);
    if (scope && input.sessionAllowed.has(scope)) {
      const optionId = optionByKind(input.request.options, 'allow_once')?.optionId;
      if (optionId) return { kind: 'selected', optionId };
    }
  }
  return { kind: 'ask' };
}

export function permissionOutcome(
  decision: UserPermissionDecision,
  options: readonly AgyPermissionOption[]
): PermissionResponse {
  if (decision === 'cancel') return { outcome: 'cancelled' };
  if (decision === 'allow' || decision === 'allowSession') {
    // allowSession 只在 EnsoCode 内存会话态记录作用域，绝不向外部 CLI 透传 allow_always。
    const optionId = optionByKind(options, 'allow_once')?.optionId;
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  }
  if (decision === 'allowAlways') {
    const optionId = selectAllow(options, true);
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  }
  const reject = optionByKind(options, 'reject_once');
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
}

/** agy 只接受 default / plan / auto。Enso 的计划模式发 plan，其余发 default。 */
export function sessionModeFor(planMode: boolean): 'plan' | 'default' {
  return planMode ? 'plan' : 'default';
}
