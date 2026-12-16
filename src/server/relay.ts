/** 无头宿主的中继地址：启动时从环境变量（含 config.toml 映射）应用，设置页改动经这里 */
import { httpOrigin, INVALID_RELAY_URL } from './config';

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

export function applyStartupRelay(
  env: Record<string, string | undefined>,
  builtinWeb: boolean,
  pair: RelayControl
): void {
  const relayUrl = env.ENSO_RELAY_URL?.trim();
  pair.setRelayAllowSelfSigned(env.ENSO_RELAY_SELF_SIGNED === '1');
  if (relayUrl && !builtinWeb) pair.setRelayUrl(relayUrl);
  if (relayUrl && builtinWeb) console.warn('[server] 已开启内置 web，忽略 ENSO_RELAY_URL');
}

export function createServerRelaySettings(options: {
  dataDir: string;
  pinned: ReadonlySet<string>;
  pair: RelayControl;
}): RelayControl {
  return options.pair;
}
