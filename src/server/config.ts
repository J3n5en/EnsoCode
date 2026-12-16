/**
 * $ENSO_DATA_DIR/config.toml：持久化 ENSO_* 设置（`enso-server config` 生成，也可手改）。
 * 优先级：命令行参数 > 环境变量 > 本文件。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { DEFAULT_WEB_PORT } from './web/config';

export const CONFIG_FILE = 'config.toml';

export interface WebSettings {
  enabled: boolean;
  host?: string;
  port?: number;
  publicUrl?: string;
}

export interface ServerConfig {
  relayUrl?: string;
  relaySelfSigned?: boolean;
  npmRegistry?: string;
  web?: WebSettings;
}

export type ConfigResult = { ok: true; config: ServerConfig } | { ok: false; error: string };

/** 可手写的键：解析报错与 `enso-server --help` 共用这张表 */
export const CONFIG_KEYS = {
  relay_url: {
    line: 'relay_url = "https://relay.example.com"',
    note: '自建中继（不开内置 web 时）',
  },
  relay_self_signed: { line: 'relay_self_signed = true', note: '允许该中继用自签证书' },
  npm_registry: { line: 'npm_registry = "https://registry.example.com"', note: '更新用的 npm 源' },
} as const;

export const WEB_KEYS = {
  enabled: { line: 'enabled = true', note: '[web] 段存在即开启，false 关闭' },
  host: { line: 'host = "127.0.0.1"', note: '监听地址' },
  port: { line: `port = ${DEFAULT_WEB_PORT}`, note: '监听端口' },
  public_url: { line: 'public_url = "https://enso.example.com"', note: '手机访问的地址' },
} as const;

const KNOWN_KEYS = `${Object.keys(CONFIG_KEYS).join(', ')}, [web] ${Object.keys(WEB_KEYS).join(' / ')}`;
const unknownKey = (key: string) => `未知配置项: ${key}（可用的键: ${KNOWN_KEYS}）`;
const wrongTop = (key: keyof typeof CONFIG_KEYS) =>
  `${key} 写法不对，应为 ${CONFIG_KEYS[key].line}`;
const wrongWeb = (key: keyof typeof WEB_KEYS) =>
  `web.${key} 写法不对，应在 [web] 段下写 ${WEB_KEYS[key].line}`;

/** 不带路径的 http(s) 地址 → origin；中继与内置 web 的公开地址都按这个校验 */
export function httpOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export const INVALID_RELAY_URL = `应为不带路径的 http(s) 地址（不是 wss://），例如 ${CONFIG_KEYS.relay_url.line}`;

export function parseServerConfig(text: string): ConfigResult {
  let raw: Record<string, unknown>;
  try {
    raw = parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `语法错误: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const config: ServerConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'web') {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return { ok: false, error: 'web 应为表 [web]' };
      const web: WebSettings = { enabled: true };
      for (const [k, v] of Object.entries(value)) {
        if (k === 'enabled') {
          if (typeof v !== 'boolean') return { ok: false, error: wrongWeb(k) };
          web.enabled = v;
        } else if (k === 'port') {
          if (typeof v !== 'number' || !Number.isInteger(v))
            return { ok: false, error: wrongWeb(k) };
          web.port = v;
        } else if (k === 'host' || k === 'public_url') {
          if (typeof v !== 'string') return { ok: false, error: wrongWeb(k) };
          if (k === 'host') web.host = v;
          else web.publicUrl = v;
        } else return { ok: false, error: unknownKey(`web.${k}`) };
      }
      config.web = web;
    } else if (key === 'relay_self_signed') {
      if (typeof value !== 'boolean') return { ok: false, error: wrongTop(key) };
      config.relaySelfSigned = value;
    } else if (key === 'relay_url') {
      if (typeof value !== 'string') return { ok: false, error: wrongTop(key) };
      const origin = httpOrigin(value);
      if (!origin)
        return { ok: false, error: `relay_url = ${str(value)} 无效：${INVALID_RELAY_URL}` };
      config.relayUrl = origin;
    } else if (key === 'npm_registry') {
      if (typeof value !== 'string') return { ok: false, error: wrongTop(key) };
      config.npmRegistry = value;
    } else return { ok: false, error: unknownKey(key) };
  }
  return { ok: true, config };
}

export function readServerConfig(dataDir: string): ConfigResult {
  const file = path.join(dataDir, CONFIG_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { ok: true, config: {} };
  }
  const result = parseServerConfig(text);
  return result.ok ? result : { ok: false, error: `${file}: ${result.error}` };
}

const str = (value: string) => JSON.stringify(value);

export function serializeServerConfig(config: ServerConfig): string {
  const lines = [
    '# enso-server 配置（`enso-server config` 生成，可手改，改完重启服务生效）',
    '# 优先级：命令行参数 > 环境变量 > 本文件',
    '',
  ];
  if (config.relayUrl) lines.push(`relay_url = ${str(config.relayUrl)}`);
  if (config.relaySelfSigned) lines.push('relay_self_signed = true');
  if (config.npmRegistry) lines.push(`npm_registry = ${str(config.npmRegistry)}`);
  const web = config.web;
  if (web) {
    if (lines.length > 3) lines.push('');
    lines.push('# 内置 web：手机直接访问本机，不经公共中继', '[web]', `enabled = ${web.enabled}`);
    if (web.host) lines.push(`host = ${str(web.host)}`);
    if (web.port !== undefined) lines.push(`port = ${web.port}`);
    if (web.publicUrl) lines.push(`public_url = ${str(web.publicUrl)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 原子写入，0600；返回文件路径 */
export function writeServerConfig(dataDir: string, config: ServerConfig): string {
  const file = path.join(dataDir, CONFIG_FILE);
  mkdirSync(dataDir, { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, serializeServerConfig(config), { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

/** 配置文件管辖的环境变量；写死在 systemd 单元里会盖过配置文件 */
export const CONFIG_ENV_KEYS = [
  'ENSO_RELAY_URL',
  'ENSO_RELAY_SELF_SIGNED',
  'ENSO_NPM_REGISTRY',
  'ENSO_WEB',
  'ENSO_WEB_HOST',
  'ENSO_WEB_PORT',
  'ENSO_PUBLIC_URL',
] as const;

export function configEnv(config: ServerConfig): Record<string, string> {
  const env: Record<string, string> = {};
  if (config.relayUrl) env.ENSO_RELAY_URL = config.relayUrl;
  if (config.relaySelfSigned) env.ENSO_RELAY_SELF_SIGNED = '1';
  if (config.npmRegistry) env.ENSO_NPM_REGISTRY = config.npmRegistry;
  const web = config.web;
  if (web?.enabled) {
    env.ENSO_WEB = '1';
    if (web.host) env.ENSO_WEB_HOST = web.host;
    if (web.port !== undefined) env.ENSO_WEB_PORT = String(web.port);
    if (web.publicUrl) env.ENSO_PUBLIC_URL = web.publicUrl;
  }
  return env;
}

/** 只补环境里没设（或为空）的键，保证环境变量优先 */
export function applyConfigEnv(
  env: Record<string, string | undefined>,
  config: ServerConfig
): void {
  for (const [key, value] of Object.entries(configEnv(config))) {
    if (!env[key]?.trim()) env[key] = value;
  }
}
