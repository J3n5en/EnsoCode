/** 无头宿主的中继地址：启动时从环境变量（含 config.toml 映射）应用，设置页改动经这里 */

export interface RelayControl {
  /** 空串回到默认中继 */
  setRelayUrl(url: string): void;
  setRelayAllowSelfSigned(allow: boolean): void;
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
