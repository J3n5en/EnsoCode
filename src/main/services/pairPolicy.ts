import { DIRECT_SIGNAL_MAX_CHARS, extractRevocationProof, type PhoneToHost } from '@enso/pair';
import { isRemoteCommandType, parseRemoteCommand } from './remoteRenderer/commands';

/**
 * 远端上行命令结构校验。
 * 纯函数，与 Electron 解耦，便于单测；pairHost 解密后先过这里再路由。
 */

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isGen = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isSignal = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= DIRECT_SIGNAL_MAX_CHARS;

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
      if (!isGen(v.nonce)) return { ok: false, error: 'invalid nonce' };
      return { ok: true, command: value as PhoneToHost };
    case 'revoked': {
      const proof = extractRevocationProof(v.proof);
      if (!proof) return { ok: false, error: 'invalid revocation proof' };
      return { ok: true, command: { type: 'revoked', proof } };
    }
    default:
      return { ok: false, error: `command not allowed: ${String(v.type)}` };
  }
}
