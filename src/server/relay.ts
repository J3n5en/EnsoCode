/**
 * 无头宿主的中继地址只有一个来源：命令行环境 > config.toml > 默认中继。
 * 启动时按它覆盖 phone-relay.json；Web 设置页改中继写回 config.toml。桌面端不走这里。
 */
import { DEFAULT_RELAY_URL } from '@enso/pair';
import {
  httpOrigin,
  INVALID_RELAY_URL,
  readServerConfig,
  type ServerConfig,
  writeServerConfig,
} from './config';

export interface RelayControl {
  /** 空串回到默认中继 */
  setRelayUrl(url: string): void;
  setRelayAllowSelfSigned(allow: boolean): void;
}

/** ENSO_RELAY_URL（命令行环境或 config.toml 映射而来）写错时启动即报，而不是到配对才失败 */
export function relayEnvError(env: Record<string, string | undefined>): string | null {
  const raw = env.ENSO_RELAY_URL?.trim();
  if (!raw || httpOrigin(raw)) return null;
  return `ENSO_RELAY_URL=${raw} 无效：${INVALID_RELAY_URL}`;
}

/** env 已合并 config.toml（applyConfigEnv）；都没配就回到默认中继，不沿用上次落盘的自定义中继 */
export function applyStartupRelay(
  env: Record<string, string | undefined>,
  builtinWeb: boolean,
  pair: RelayControl
): void {
  const relayUrl = env.ENSO_RELAY_URL?.trim();
  pair.setRelayAllowSelfSigned(env.ENSO_RELAY_SELF_SIGNED === '1');
  if (builtinWeb) {
    if (relayUrl) console.warn('[server] 已开启内置 web，忽略 ENSO_RELAY_URL');
    return;
  }
  pair.setRelayUrl(relayUrl ? (httpOrigin(relayUrl) ?? relayUrl) : '');
}

/** Web 设置页的中继改动：先写回 config.toml，再即时生效；被环境变量钉死的键不改 */
export function createServerRelaySettings(options: {
  dataDir: string;
  /** 启动环境里（非 config.toml）设了的 CONFIG_ENV_KEYS */
  pinned: ReadonlySet<string>;
  pair: RelayControl;
}): RelayControl {
  const { dataDir, pinned, pair } = options;
  const save = (envKey: string, patch: (config: ServerConfig) => ServerConfig): boolean => {
    if (pinned.has(envKey)) {
      console.warn(
        `[server] 中继设置由环境变量 ${envKey} 指定（服务单元或启动环境），设置页改动不生效`
      );
      return false;
    }
    const current = readServerConfig(dataDir);
    if (!current.ok) {
      console.warn(`[server] 配置文件有误，未保存中继设置：${current.error}`);
      return false;
    }
    writeServerConfig(dataDir, patch(current.config));
    return true;
  };
  return {
    setRelayUrl(url) {
      const raw = url.trim();
      const origin = raw ? httpOrigin(raw) : null;
      if (raw && !origin) {
        console.warn(`[server] 中继地址 ${raw} 无效：${INVALID_RELAY_URL}`);
        return;
      }
      const relayUrl = origin === DEFAULT_RELAY_URL ? undefined : (origin ?? undefined);
      if (save('ENSO_RELAY_URL', (config) => ({ ...config, relayUrl })))
        pair.setRelayUrl(relayUrl ?? '');
    },
    setRelayAllowSelfSigned(allow) {
      if (
        save('ENSO_RELAY_SELF_SIGNED', (config) => ({
          ...config,
          relaySelfSigned: allow || undefined,
        }))
      )
        pair.setRelayAllowSelfSigned(allow);
    },
  };
}
