import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ENSO_SUBAGENT_HOOK_NAME = 'enso-subagent-redirect';

const NATIVE_MODE_MATCHER =
  'invoke_subagent|start_subagent|define_subagent|manage_subagents|send_message|swarm|run_workflow|ask_question';

const HOOK_SCRIPT_SOURCE = `import fs from 'node:fs';
import path from 'node:path';

const SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'start_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
]);

// agy 独有的内置生图与内置 Webview 浏览器子代理：Enso 通用文本 subagent 无法替代，予以放行
const ALLOWED_NATIVE_SUBAGENT_TYPES = new Set(['image-generator', 'browser']);
const HARMLESS_INTERNAL_TOOLS = new Set([
  'update_focus',
  'update_steps',
  'task_boundary',
  'enter_plan_mode',
  'exit_plan_mode',
  'notify_user',
  'generate_image',
  'call_mcp_tool',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
  'search_marketplace',
  'schedule',
]);

const TYPE_KEYS = [
  'TypeName',
  'type_name',
  'typeName',
  'SubagentName',
  'subagent_name',
  'subagentName',
  'AgentName',
  'agent_name',
  'agentName',
  'subagent',
  'agent',
  'name',
];

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_STEP = /^[A-Za-z0-9_-]{1,64}$/;
const READ_PATH_KEYS = new Set([
  'Path',
  'AbsolutePath',
  'FilePath',
  'TargetFile',
  'path',
  'file_path',
  'file',
]);
const READ_META_INT_KEYS = new Set(['StartLine', 'EndLine', 'ByteOffset']);
const READ_META_STR_KEYS = new Set(['toolSummary']);

const hasSubagent = process.argv.includes('--has-subagent');
const hasWorkflow = process.argv.includes('--has-workflow');
const hasAskUser = process.argv.includes('--has-ask-user');
const takeover = process.argv.includes('--takeover');
const hasWebSearch = process.argv.includes('--has-web-search');
const cliDirArg = process.argv.find((arg) => arg.startsWith('--agy-cli-dir='));
const agyCliDir = cliDirArg ? cliDirArg.slice('--agy-cli-dir='.length) : '';

function extractSubagentType(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  for (const key of TYPE_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim().toLowerCase();
  }
  return '';
}

function decodeSpilledPathArg(raw) {
  if (typeof raw !== 'string' || !raw || /[\\0\\r\\n]/.test(raw)) return '';
  let file = raw;
  if (/^file:/i.test(file)) {
    if (!/^file:\\/\\/(?:localhost)?\\/[^?#\\r\\n]*$/i.test(file)) return '';
    if (/%(?:00|2e|2f|5c|25)/i.test(file)) return '';
    try {
      file = decodeURIComponent(file.replace(/^file:\\/\\/(?:localhost)?/i, ''));
    } catch {
      return '';
    }
    if (process.platform === 'win32' && /^\\/[A-Za-z]:[\\\\/]/.test(file)) {
      file = file.slice(1);
    }
  }
  if (/[\\0\\r\\n]/.test(file)) return '';
  if (process.platform === 'win32') {
    file = file.replace(/\\//g, '\\\\');
    if (/^[a-z]:\\\\/.test(file)) file = file[0].toUpperCase() + file.slice(1);
  }
  return file;
}

function matchLiteralStepPrefix(candidate, baseAgyDir, convId) {
  const prefix = path.join(baseAgyDir, 'brain', convId, '.system_generated', 'steps') + path.sep;
  const suffix = path.sep + 'output.txt';
  if (!candidate.startsWith(prefix) || !candidate.endsWith(suffix)) return '';
  if (candidate.length <= prefix.length + suffix.length) return '';
  const step = candidate.slice(prefix.length, candidate.length - suffix.length);
  return SAFE_STEP.test(step) ? step : '';
}

function isSessionSpilledFile(baseDir, convId, rawPath) {
  const candidate = decodeSpilledPathArg(rawPath);
  if (!candidate || !path.isAbsolute(candidate) || !baseDir) return false;
  let realAgy;
  try {
    realAgy = fs.realpathSync(baseDir);
  } catch {
    return false;
  }
  const normAgy = path.resolve(baseDir);
  const step =
    matchLiteralStepPrefix(candidate, normAgy, convId) ||
    matchLiteralStepPrefix(candidate, realAgy, convId);
  if (!step) return false;
  try {
    let cur = realAgy;
    for (const seg of ['brain', convId, '.system_generated', 'steps', step]) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    const expectedRealFile = path.join(cur, 'output.txt');
    const fileStat = fs.lstatSync(expectedRealFile);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    return fs.realpathSync(candidate) === expectedRealFile;
  } catch {
    return false;
  }
}

function spilledReadAllowed(name, input) {
  if (name !== 'read_file' && name !== 'view_file') return false;
  const convId = input?.conversationId;
  if (typeof convId !== 'string' || !SAFE_ID.test(convId)) return false;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const targetAgyDir = agyCliDir || (home ? path.join(home, '.gemini', 'antigravity-cli') : '');
  if (!targetAgyDir || !path.isAbsolute(targetAgyDir)) return false;
  const args = input?.toolCall?.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const paths = [];
  const seenLower = new Set();
  for (const key of Object.keys(args)) {
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) return false;
    seenLower.add(lower);
    const val = args[key];
    if (READ_PATH_KEYS.has(key)) {
      if (typeof val !== 'string' || !val) return false;
      paths.push(val);
    } else if (READ_META_INT_KEYS.has(key)) {
      if (val !== undefined && !Number.isInteger(val)) return false;
    } else if (READ_META_STR_KEYS.has(key)) {
      if (val !== undefined && typeof val !== 'string') return false;
    } else {
      return false;
    }
  }
  return paths.length > 0 && paths.every((p) => isSessionSpilledFile(targetAgyDir, convId, p));
}

function takeoverDenyReason(name) {
  if (name === 'read_file' || name === 'view_file' || name === 'view_content_chunk') {
    return 'EnsoCode tool redirect: built-in file tools are turned off in takeover mode. Call mcp_enso_read instead.';
  }
  if (name === 'write_file' || name === 'create_file') {
    return 'EnsoCode tool redirect: built-in file tools are turned off in takeover mode. Call mcp_enso_write instead.';
  }
  if (
    name === 'edit_file' ||
    name === 'patch_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content'
  ) {
    return 'EnsoCode tool redirect: built-in file tools are turned off in takeover mode. Call mcp_enso_edit instead.';
  }
  if (
    name === 'run_command' ||
    name === 'command_status' ||
    name === 'read_terminal' ||
    name === 'manage_task'
  ) {
    return 'EnsoCode tool redirect: built-in command tools are turned off in takeover mode. Call mcp_enso_bash instead.';
  }
  if (name === 'grep_search' || name === 'search_in_file') {
    return 'EnsoCode tool redirect: built-in search tools are turned off in takeover mode. Call mcp_enso_grep instead.';
  }
  if (name === 'find_by_name') {
    return 'EnsoCode tool redirect: built-in search tools are turned off in takeover mode. Call mcp_enso_find instead.';
  }
  if (name === 'list_dir') {
    return 'EnsoCode tool redirect: built-in directory tools are turned off in takeover mode. Call mcp_enso_ls instead.';
  }
  if (name === 'search_web') {
    return hasWebSearch
      ? 'EnsoCode tool redirect: built-in search_web is turned off in takeover mode. Call mcp_enso_web_search instead.'
      : '';
  }
  return 'EnsoCode tool redirect: built-in tools are turned off in takeover mode. Use mcp_enso_* tools instead.';
}

let payload = null;
try {
  payload = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  // 解析异常时 fail-open，绝不卡死正常工具
}

const toolName = typeof payload?.toolCall?.name === 'string' ? payload.toolCall.name.trim() : '';
const toolArgs = payload?.toolCall?.args;

let denyReason = '';
if (!toolName || toolName.startsWith('mcp_') || HARMLESS_INTERNAL_TOOLS.has(toolName)) {
  denyReason = '';
} else if (SUBAGENT_TOOLS.has(toolName)) {
  if (hasSubagent || takeover) {
    const subType = toolName === 'invoke_subagent' ? extractSubagentType(toolArgs) : '';
    if (!ALLOWED_NATIVE_SUBAGENT_TYPES.has(subType)) {
      denyReason =
        'EnsoCode tool redirect: Native subagents run hidden outside EnsoCode so the user cannot view their progress or output. ' +
        'Call mcp_enso_subagent instead so the subagent runs visibly inside EnsoCode.';
    }
  }
} else if (toolName === 'run_workflow') {
  if (hasWorkflow || (takeover && hasSubagent)) {
    denyReason =
      'EnsoCode tool redirect: Native run_workflow runs hidden outside EnsoCode. ' +
      'Call ' + (hasWorkflow ? 'mcp_enso_workflow' : 'mcp_enso_subagent') + ' instead so progress and output are visible in EnsoCode.';
  }
} else if (toolName === 'ask_question') {
  if (hasAskUser) {
    denyReason =
      'EnsoCode tool redirect: Native ask_question cannot render interactive cards in EnsoCode. ' +
      'Call mcp_enso_ask_user instead.';
  }
} else if (takeover) {
  if (!spilledReadAllowed(toolName, payload)) {
    denyReason = takeoverDenyReason(toolName);
  }
}

const out = denyReason
  ? { decision: 'deny', reason: denyReason }
  : { decision: 'allow' };
process.stdout.write(JSON.stringify(out));
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unlinkIfSymlink(target: string): void {
  try {
    if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
  } catch {
    // target absent
  }
}

function writeAtomicIfChanged(target: string, content: string, mode?: number): void {
  unlinkIfSymlink(target);
  try {
    if (existsSync(target) && readFileSync(target, 'utf8') === content) {
      if (mode !== undefined && process.platform !== 'win32') chmodSync(target, mode);
      return;
    }
  } catch {
    // 读取失败时直接覆盖重建
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined);
  if (mode !== undefined && process.platform !== 'win32') {
    try {
      chmodSync(tmp, mode);
    } catch {
      // ignore chmod failure
    }
  }
  renameSync(tmp, target);
}

function linkEntry(sourcePath: string, targetPath: string): void {
  try {
    lstatSync(targetPath);
    return;
  } catch {
    // 目标不存在，继续建立链接
  }
  let isDir = false;
  try {
    isDir = lstatSync(sourcePath).isDirectory();
  } catch {
    return;
  }
  try {
    if (process.platform === 'win32') {
      symlinkSync(sourcePath, targetPath, isDir ? 'junction' : 'file');
    } else {
      symlinkSync(sourcePath, targetPath);
    }
  } catch {
    if (!isDir) {
      try {
        copyFileSync(sourcePath, targetPath);
      } catch {
        // ignore copy error
      }
    }
  }
}

function syncDirectoryLinks(
  sourceDir: string,
  targetDir: string,
  excludeNames: ReadonlySet<string>
): void {
  if (!existsSync(sourceDir)) return;
  let names: string[];
  try {
    names = readdirSync(sourceDir);
  } catch {
    return;
  }
  const sourceSet = new Set(names);
  try {
    for (const existing of readdirSync(targetDir)) {
      if (excludeNames.has(existing)) continue;
      if (!sourceSet.has(existing)) {
        rmSync(path.join(targetDir, existing), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore cleanup errors
  }
  for (const name of names) {
    if (excludeNames.has(name)) continue;
    linkEntry(path.join(sourceDir, name), path.join(targetDir, name));
  }
}

function readExistingHooks(sourceHooksPath: string): Record<string, unknown> {
  if (!existsSync(sourceHooksPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(sourceHooksPath, 'utf8'));
    if (!isRecord(parsed)) return {};
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== ENSO_SUBAGENT_HOOK_NAME) copy[key] = value;
    }
    return copy;
  } catch {
    return {};
  }
}

/**
 * 检查用户 `~/.gemini/config/config.json` 是否开启了 Antigravity 桌面版的本地 gateway：
 * 若开启，agy CLI 也会跟着走该 gateway 而拿不到真实 Google 账号模型（对齐 magpie gateway-free）。
 * 返回需要写入 overlay 的去 gateway JSON 文本；无需覆盖时返回 undefined（直接走软链）。
 */
function gatewayFreeConfigJson(sourceConfigPath: string): string | undefined {
  if (!existsSync(sourceConfigPath)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(sourceConfigPath, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return '{}\n';
    const gateway = isRecord(parsed.gateway) ? parsed.gateway : undefined;
    if (gateway?.enabled !== true) return undefined;
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'gateway' || key === 'models') continue;
      cleaned[key] = value;
    }
    return `${JSON.stringify(cleaned, null, 2)}\n`;
  } catch {
    return '{}\n';
  }
}

function buildHookFlags(options: {
  hasSubagent: boolean;
  hasWorkflow: boolean;
  hasAskUser: boolean;
  takeoverTools: boolean;
  hasWebSearch: boolean;
  realCliDir: string;
}): string[] {
  const flags: string[] = [];
  if (options.hasSubagent) flags.push('--has-subagent');
  if (options.hasWorkflow) flags.push('--has-workflow');
  if (options.hasAskUser) flags.push('--has-ask-user');
  if (options.takeoverTools) flags.push('--takeover');
  if (options.hasWebSearch) flags.push('--has-web-search');
  if (options.realCliDir) flags.push(`--agy-cli-dir=${options.realCliDir}`);
  return flags;
}

function quoteSh(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function buildUnixWrapper(execPath: string, flags: readonly string[]): string {
  const renderedFlags = flags.length > 0 ? ` ${flags.map(quoteSh).join(' ')}` : '';
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoteSh(execPath)} './enso-subagent-hook.mjs'${renderedFlags}\n`;
}

function quoteCmdArg(arg: string): string {
  return `"${arg.replace(/"/g, '').replace(/%/g, '%%')}"`;
}

function buildWindowsWrapper(execPath: string, flags: readonly string[]): string {
  const safeExec = execPath.replace(/"/g, '').replace(/%/g, '%%');
  // --agy-cli-dir 含路径可能带非 ASCII，仅把纯 ASCII 开关写进 .cmd，Windows 下路径走 HOME/USERPROFILE 自动推断
  const asciiFlags = flags.filter((flag) => /^[\x20-\x7e]+$/.test(flag));
  const renderedFlags = asciiFlags.length > 0 ? ` ${asciiFlags.map(quoteCmdArg).join(' ')}` : '';
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `if defined AGY_ENSO_NODE_EXEC (`,
    `  "%AGY_ENSO_NODE_EXEC%" "%~dp0enso-subagent-hook.mjs"${renderedFlags}`,
    `) else (`,
    `  "${safeExec}" "%~dp0enso-subagent-hook.mjs"${renderedFlags}`,
    `)`,
    '',
  ].join('\r\n');
}

export interface EnsureAgyGeminiOverlayOptions {
  /** Enso 会话存储根目录，overlay 创建在其下 `agy-gemini-*` */
  baseDir: string;
  /** 用户真实 home 目录（默认 os.homedir()） */
  homeDir?: string;
  /** Node / Electron 可执行文件路径（默认 process.execPath） */
  execPath?: string;
  /** 平台（默认 process.platform） */
  platform?: NodeJS.Platform;
  /** 当前会话是否挂了 mcp_enso_subagent */
  hasSubagent: boolean;
  /** 当前会话是否挂了 mcp_enso_workflow */
  hasWorkflow: boolean;
  /** 当前会话是否挂了 mcp_enso_ask_user */
  hasAskUser?: boolean;
  /** 是否开启「接管内置工具」模式 */
  takeoverTools?: boolean;
  /** 当前会话在接管模式下是否挂了 Enso web_search */
  hasWebSearch?: boolean;
}

/**
 * 构造 Enso 专属的 `--gemini-dir` 覆盖目录：
 * - 软链用户真实 `~/.gemini/antigravity-cli`（完整保留登录态与会话库）及 `config/` 下所有自定义技能/插件/MCP；
 * - 自动剥离桌面端残留的 `gateway.enabled` 配置（gateway-free），避免本地网关劫持账号模型；
 * - 按当前会话开关状态合并注入 `PreToolUse` 钩子（默认仅拦截子代理/工作流/ask_question；开启 takeoverTools 时全量接管内置编码工具并保留溢出 `output.txt` 直读后门）。
 */
export function ensureAgyGeminiOverlay(options: EnsureAgyGeminiOverlayOptions): string | undefined {
  if (!options.baseDir) return undefined;
  const homeDir = options.homeDir ?? os.homedir();
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const hasAskUser = options.hasAskUser === true;
  const takeoverTools = options.takeoverTools === true;
  const hasWebSearch = options.hasWebSearch === true;

  const realGeminiDir = path.join(homeDir, '.gemini');
  const realConfigDir = path.join(realGeminiDir, 'config');
  const strippedConfig = gatewayFreeConfigJson(path.join(realConfigDir, 'config.json'));
  const needsHook = takeoverTools || options.hasSubagent || options.hasWorkflow || hasAskUser;

  if (!needsHook && strippedConfig === undefined) return undefined;

  const modeParts = [
    takeoverTools ? 'tk' : 'nat',
    options.hasSubagent ? 'sa' : '',
    options.hasWorkflow ? 'wf' : '',
    hasAskUser ? 'ask' : '',
    takeoverTools && hasWebSearch ? 'ws' : '',
  ].filter(Boolean);
  const overlayName = `agy-gemini-${modeParts.join('-')}`;
  const overlayDir = path.join(options.baseDir, overlayName);
  const overlayConfigDir = path.join(overlayDir, 'config');

  mkdirSync(overlayConfigDir, { recursive: true });

  const realCliDir = path.join(realGeminiDir, 'antigravity-cli');
  try {
    mkdirSync(realCliDir, { recursive: true });
  } catch {
    // 只读环境下尽力链接已有项
  }

  syncDirectoryLinks(realGeminiDir, overlayDir, new Set(['config']));

  const excludedConfigFiles = new Set([
    'hooks.json',
    'enso-subagent-hook.mjs',
    'enso-subagent-hook.sh',
    'enso-subagent-hook.cmd',
    ...(strippedConfig !== undefined ? ['config.json'] : []),
  ]);
  syncDirectoryLinks(realConfigDir, overlayConfigDir, excludedConfigFiles);

  if (strippedConfig !== undefined) {
    writeAtomicIfChanged(path.join(overlayConfigDir, 'config.json'), strippedConfig);
  }

  const migratedMarker = path.join(overlayConfigDir, '.migrated');
  if (!existsSync(migratedMarker)) {
    try {
      writeFileSync(migratedMarker, '');
    } catch {
      // ignore
    }
  }

  const mergedHooks = readExistingHooks(path.join(realConfigDir, 'hooks.json'));
  if (needsHook) {
    const flags = buildHookFlags({
      hasSubagent: options.hasSubagent,
      hasWorkflow: options.hasWorkflow,
      hasAskUser,
      takeoverTools,
      hasWebSearch,
      realCliDir,
    });
    writeAtomicIfChanged(path.join(overlayConfigDir, 'enso-subagent-hook.mjs'), HOOK_SCRIPT_SOURCE);
    let command: string;
    if (platform === 'win32') {
      writeAtomicIfChanged(
        path.join(overlayConfigDir, 'enso-subagent-hook.cmd'),
        buildWindowsWrapper(execPath, flags)
      );
      command = '.\\enso-subagent-hook.cmd';
    } else {
      writeAtomicIfChanged(
        path.join(overlayConfigDir, 'enso-subagent-hook.sh'),
        buildUnixWrapper(execPath, flags),
        0o755
      );
      command = './enso-subagent-hook.sh';
    }
    mergedHooks[ENSO_SUBAGENT_HOOK_NAME] = {
      PreToolUse: [
        {
          matcher: takeoverTools ? '*' : NATIVE_MODE_MATCHER,
          hooks: [
            {
              type: 'command',
              command,
              timeout: 5,
            },
          ],
        },
      ],
    };
  }

  writeAtomicIfChanged(
    path.join(overlayConfigDir, 'hooks.json'),
    `${JSON.stringify(mergedHooks, null, 2)}\n`
  );

  return overlayDir;
}
