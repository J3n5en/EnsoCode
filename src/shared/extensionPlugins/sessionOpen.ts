/** 会话打开时插件按会话追加的能力：清单声明、返回值校验与环境变量名约束；Main 与清单解析共用 */

/** 每个插件的等待上限；插件并行询问，合计也约是这个值 */
export const SESSION_OPEN_TIMEOUT_MS = 3_000;
/** 所有插件追加的 system prompt 合计上限（字符） */
export const SESSION_OPEN_APPEND_MAX = 16 * 1024;
/** 每个插件、每个会话最多注入的环境变量数 */
export const SESSION_ENV_MAX = 32;
/** 单个环境变量值的上限（字符） */
export const SESSION_ENV_VALUE_MAX = 4096;

/** 清单 `contributes.sessionOpen`：会话打开时可能追加的名字，全部要事先声明 */
export interface PluginSessionOpenContrib {
  /** 本插件 `agentTools` 里的工具名；列出后不再对所有会话生效 */
  tools: string[];
  /** 本插件 `mcpServers` 里的服务名；列出后不再对所有会话生效 */
  mcpServers: string[];
  /** 可以注入会话 shell 的环境变量名 */
  env: string[];
}

/** session_open 事件载荷；只在主会话（含 btw 旁支会话）打开时触发，子代理与 coworker 不触发 */
export interface SessionOpenPayload {
  sessionId: string;
  /** 会话的当前代次；崩溃恢复同一代次不重新询问 */
  generation: string;
  projectId: string | null;
  cwd: string;
  presetId: string | null;
  secretary: boolean;
  /** 从历史记录恢复的会话 */
  resumed: boolean;
  /** btw 旁支会话的所属主会话；其余为 null */
  parentSessionId: string | null;
}

/** session_open 处理函数的返回值；未声明的名字被忽略 */
export interface SessionOpenResult {
  tools?: string[];
  mcpServers?: string[];
  env?: Record<string, string>;
  systemPromptAppend?: string;
}

/** 校验过的单个插件对一个会话的追加 */
export interface PluginSessionInjection {
  tools: string[];
  mcpServers: string[];
  env: Record<string, string>;
  systemPromptAppend?: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** 会改变 shell、工具链或宿主行为，或带凭据的变量；大小写不敏感 */
const DENIED_ENV =
  /^(ENSO_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|NODE_EXTRA_CA_CERTS$|LD_|DYLD_|PATH$|PATHEXT$|HOME$|USERPROFILE$|SHELL$|USER$|LOGNAME$|PWD$|OLDPWD$|TMPDIR$|TMP$|TEMP$|IFS$|CDPATH$|BASH_ENV$|ENV$|ZDOTDIR$|PROMPT_COMMAND$|PS[1-4]$|SHELLOPTS$|BASHOPTS$|GLOBIGNORE$|LANG$|LC_|TERM$|PAGER$|EDITOR$|VISUAL$|GIT_|SSH_|GPG_|GNUPGHOME$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|PYTHON|PERL5|RUBY|NPM_CONFIG_|JAVA_TOOL_OPTIONS$|_JAVA_OPTIONS$|CLASSPATH$|SUDO_|XDG_|COMSPEC$|SYSTEMROOT$|APPDATA$|LOCALAPPDATA$|DISPLAY$)/i;

export function isSessionEnvNameAllowed(name: string): boolean {
  return ENV_NAME.test(name) && !DENIED_ENV.test(name);
}

/** 安装确认里的一行：会话打开时可能追加的工具、MCP 服务与环境变量名；都没声明时为空串 */
export function describeSessionOpen(contrib: PluginSessionOpenContrib): string {
  return [
    contrib.tools.length > 0 ? `工具 ${contrib.tools.join(', ')}` : '',
    contrib.mcpServers.length > 0 ? `MCP ${contrib.mcpServers.join(', ')}` : '',
    contrib.env.length > 0 ? `环境变量 ${contrib.env.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('；');
}

export function isSessionEnvValue(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= SESSION_ENV_VALUE_MAX && !value.includes('\0')
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const declaredNames = (value: unknown, declared: readonly string[]): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((name): name is string => declared.includes(name)))]
    : [];

/** 插件返回值 → 只含清单声明过的名字；不合法的部分丢弃，不报错 */
export function parseSessionOpenResult(
  raw: unknown,
  declared: PluginSessionOpenContrib
): PluginSessionInjection {
  if (!isRecord(raw)) return { tools: [], mcpServers: [], env: {} };
  const env: Record<string, string> = {};
  if (isRecord(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (Object.keys(env).length >= SESSION_ENV_MAX) break;
      if (declared.env.includes(key) && isSessionEnvValue(value)) env[key] = value;
    }
  }
  const append =
    typeof raw.systemPromptAppend === 'string' && raw.systemPromptAppend.length > 0
      ? raw.systemPromptAppend.slice(0, SESSION_OPEN_APPEND_MAX)
      : undefined;
  return {
    tools: declaredNames(raw.tools, declared.tools),
    mcpServers: declaredNames(raw.mcpServers, declared.mcpServers),
    env,
    ...(append ? { systemPromptAppend: append } : {}),
  };
}
