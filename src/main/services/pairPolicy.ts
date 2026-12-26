import {
  DIRECT_SIGNAL_MAX_CHARS,
  extractRevocationProof,
  type LinkDropReport,
  type PhoneToHost,
} from '@enso/pair';
import { isRemoteCommandType, parseRemoteCommand } from './remoteRenderer/commands';

/**
 * 远端上行命令结构校验。
 * 纯函数，与 Electron 解耦，便于单测；pairHost 解密后先过这里再路由。
 */

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isGen = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isSignal = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= DIRECT_SIGNAL_MAX_CHARS;

const MAX_LINK_DIAGNOSTIC_DROPS = 50;
/** Date 能表示的最大毫秒数，超过后 toISOString 会抛错 */
const MAX_DATE_MS = 8.64e15;
const VALID_DROP_TRANSPORTS = new Set(['quic', 'wss', 'direct']);

function parseLinkDropReports(raw: unknown): LinkDropReport[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINK_DIAGNOSTIC_DROPS) {
    return null;
  }
  const out: LinkDropReport[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id !== 'string' ||
      r.id.length === 0 ||
      r.id.length > 64 ||
      typeof r.at !== 'number' ||
      !Number.isFinite(r.at) ||
      r.at < 0 ||
      r.at > MAX_DATE_MS ||
      typeof r.cause !== 'string' ||
      !/^[a-z-]{1,48}$/.test(r.cause) ||
      typeof r.transport !== 'string' ||
      !VALID_DROP_TRANSPORTS.has(r.transport)
    ) {
      return null;
    }
    if (r.code !== undefined && (!Number.isInteger(r.code) || (r.code as number) < 0)) {
      return null;
    }
    if (r.detail !== undefined && (typeof r.detail !== 'string' || r.detail.length > 256)) {
      return null;
    }
    if (
      r.posixError !== undefined &&
      (!Number.isInteger(r.posixError) || (r.posixError as number) < 0)
    ) {
      return null;
    }
    out.push({
      id: r.id,
      at: r.at,
      cause: r.cause,
      transport: r.transport as LinkDropReport['transport'],
      ...(r.code !== undefined ? { code: r.code as number } : {}),
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
      ...(r.posixError !== undefined ? { posixError: r.posixError as number } : {}),
    });
  }
  return out;
}

export function formatLinkDropLog(deviceName: string, drop: LinkDropReport): string {
  const iso = new Date(drop.at).toISOString();
  const parts = [
    `[pair] ${deviceName}: phone-link-drop`,
    `at=${iso}`,
    `transport=${drop.transport}`,
    `cause=${drop.cause}`,
  ];
  if (drop.code !== undefined) parts.push(`code=${drop.code}`);
  if (drop.posixError !== undefined) parts.push(`posix=${drop.posixError}`);
  if (drop.detail) parts.push(`detail=${drop.detail}`);
  return parts.join(' ');
}

export type CommandCheck = { ok: true; command: PhoneToHost } | { ok: false; error: string };

/** 结构校验：类型白名单 + 必填字段 */
export function parsePhoneCommand(value: unknown): CommandCheck {
  if (typeof value !== 'object' || value === null) return { ok: false, error: 'not an object' };
  const v = value as Record<string, unknown>;
  if (isRemoteCommandType(v.type)) return parseRemoteCommand(v);
  switch (v.type) {
    case 'snapshot':
      return { ok: true, command: value as PhoneToHost };
    case 'push-subscribe': {
      const sub = v.subscription as Record<string, unknown> | undefined;
      if (typeof sub !== 'object' || sub === null) {
        return { ok: false, error: 'missing subscription' };
      }
      // 推送端点只能是 https：main 会向它发请求，不接受远端指向任意协议/内网
      if (!isStr(sub.endpoint) || !sub.endpoint.startsWith('https://')) {
        return { ok: false, error: 'invalid endpoint' };
      }
      const keys = sub.keys as Record<string, unknown> | undefined;
      if (typeof keys !== 'object' || keys === null || !isStr(keys.p256dh) || !isStr(keys.auth)) {
        return { ok: false, error: 'invalid keys' };
      }
      return { ok: true, command: value as PhoneToHost };
    }
    case 'push-unsubscribe':
      return { ok: true, command: value as PhoneToHost };
    case 'presence':
      if (typeof v.visible !== 'boolean') return { ok: false, error: 'invalid visible' };
      return { ok: true, command: value as PhoneToHost };
    case 'direct-offer':
      if (!isGen(v.gen)) return { ok: false, error: 'invalid gen' };
      if (!isSignal(v.sdp)) return { ok: false, error: 'invalid sdp' };
      return { ok: true, command: value as PhoneToHost };
    case 'direct-ice':
      if (!isGen(v.gen)) return { ok: false, error: 'invalid gen' };
      if (!isSignal(v.candidate)) return { ok: false, error: 'invalid candidate' };
      if (v.sdpMid !== null && typeof v.sdpMid !== 'string') {
        return { ok: false, error: 'invalid sdpMid' };
      }
      return { ok: true, command: value as PhoneToHost };
    case 'direct-close':
      if (!isGen(v.gen)) return { ok: false, error: 'invalid gen' };
      return { ok: true, command: value as PhoneToHost };
    case 'probe':
    case 'probe-ack':
      if (!isGen(v.nonce)) return { ok: false, error: 'invalid nonce' };
      return { ok: true, command: value as PhoneToHost };
    case 'link-diagnostics': {
      const drops = parseLinkDropReports(v.drops);
      if (!drops) return { ok: false, error: 'invalid link-diagnostics' };
      return { ok: true, command: { type: 'link-diagnostics', drops } };
    }
    case 'revoked': {
      const proof = extractRevocationProof(v.proof);
      if (!proof) return { ok: false, error: 'invalid revocation proof' };
      return { ok: true, command: { type: 'revoked', proof } };
    }
    default:
      return { ok: false, error: `command not allowed: ${String(v.type)}` };
  }
}
