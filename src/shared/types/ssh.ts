import { isUuid } from '../builtinAgents';
import { normalizeSshKeyPath } from '../ssh';

export type SshAuth = 'key' | 'password';

/** 渲染层可见的未知主机密钥挑战；不含 known_hosts 整行 */
export interface SshHostKeyChallenge {
  host: string;
  port: number;
  fingerprint: string;
  keyType: string;
}

/** 渲染层可见的连接投影；密码永不出现 */
export interface SshConnection {
  id: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  auth: SshAuth;
  hasPassword: boolean;
  /** 仅 key 认证:用户填写的私钥路径(未展开 ~),回填编辑表单用 */
  keyPath?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const allowed = ['id', 'name', 'host', 'user', 'port', 'auth', 'hasPassword', 'keyPath'] as const;
const hostKeyKeys = ['host', 'port', 'fingerprint', 'keyType'] as const;

export function parseSshConnection(value: unknown): SshConnection | null {
  if (
    !isRecord(value) ||
    !Object.keys(value).every((key) => (allowed as readonly string[]).includes(key))
  ) {
    return null;
  }
  if (!isUuid(value.id) || !isNonEmptyString(value.name) || !isNonEmptyString(value.host)) {
    return null;
  }
  if (value.auth !== 'key' && value.auth !== 'password') return null;
  if (typeof value.hasPassword !== 'boolean') return null;
  if (value.user !== undefined && typeof value.user !== 'string') return null;
  if (
    value.port !== undefined &&
    (!Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65535)
  ) {
    return null;
  }
  if (value.keyPath !== undefined) {
    const normalized = normalizeSshKeyPath(value.keyPath);
    if (!normalized.ok || normalized.keyPath !== value.keyPath) return null;
  }
  return value as unknown as SshConnection;
}

export function parseSshHostKeyChallenge(value: unknown): SshHostKeyChallenge | null {
  if (
    !isRecord(value) ||
    !Object.keys(value).every((key) => (hostKeyKeys as readonly string[]).includes(key))
  ) {
    return null;
  }
  if (!isNonEmptyString(value.host) || !isNonEmptyString(value.keyType)) return null;
  if (!isNonEmptyString(value.fingerprint) || !value.fingerprint.startsWith('SHA256:')) {
    return null;
  }
  if (
    !Number.isInteger(value.port) ||
    (value.port as number) < 1 ||
    (value.port as number) > 65535
  ) {
    return null;
  }
  return {
    host: value.host,
    port: value.port as number,
    fingerprint: value.fingerprint,
    keyType: value.keyType,
  };
}
