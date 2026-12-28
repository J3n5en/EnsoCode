import type { RemoteScreenLockInputCommand } from '@shared/computer/remoteScreen';
import { resolveWinKey } from '../winKey';

/** 与 native/win-lock-service/src/logic/protocol.rs 一起改 */
export const LOCK_SERVICE_PROTOCOL = 4;
/** 这个前缀下只有管理员能建管道，别的程序没法冒充服务来骗按键 */
export const LOCK_SERVICE_PIPE =
  '\\\\.\\pipe\\ProtectedPrefix\\Administrators\\EnsoCode\\LockScreen';

const MAX_MESSAGE = 8 * 1024 * 1024;
const MODIFIER_BITS: Readonly<Record<string, number>> = { shift: 1, ctrl: 2, cmd: 2, alt: 4 };

export type LockServiceEvent =
  | { kind: 'hello'; protocol: number; answer: 'ready' | 'refused' | 'away' }
  | { kind: 'frame'; width: number; height: number; jpeg: Buffer }
  | {
      kind: 'key-result';
      id: number;
      sent: boolean;
      attemptsRemaining: number;
      retryAfterMs: number;
    }
  | { kind: 'unavailable' }
  | { kind: 'desktop-input-done'; id: number; sent: boolean }
  | { kind: 'secure-desktop-inactive' };

function message(type: number, content: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32LE(1 + content.length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, content]);
}

export function encodeHello(): Buffer {
  const content = Buffer.alloc(2);
  content.writeUInt16LE(LOCK_SERVICE_PROTOCOL);
  return message(1, content);
}

export function encodeStart(options: {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}): Buffer {
  const content = Buffer.alloc(5);
  content.writeUInt16LE(options.maxWidth, 0);
  content.writeUInt16LE(options.maxHeight, 2);
  content.writeUInt8(options.quality, 4);
  return message(2, content);
}

export function encodeStop(): Buffer {
  return message(3);
}

/** 服务不收的键（Win 键、功能键等）返回 null */
export function encodeKey(id: number, command: RemoteScreenLockInputCommand): Buffer | null {
  const content = Buffer.alloc(10);
  content.writeUInt32LE(id, 0);
  if (command.kind === 'text') {
    content.writeUInt32LE(command.text.codePointAt(0) ?? 0, 6);
    return message(4, content);
  }
  const { code, modifier } = resolveWinKey(command.key);
  if (code === undefined || modifier) return null;
  let bits = 0;
  for (const name of command.modifiers ?? []) {
    const bit = MODIFIER_BITS[name];
    if (!bit) return null;
    bits |= bit;
  }
  content.writeUInt8(1, 4);
  content.writeUInt8(bits, 5);
  content.writeUInt32LE(code, 6);
  return message(4, content);
}

/** 仅用于解锁后的 Default 桌面管理员窗口控制 */
export function encodeDesktopMouse(
  id: number,
  event: { x: number; y: number; flags: number; data?: number }
): Buffer {
  const content = Buffer.alloc(20);
  content.writeUInt32LE(id >>> 0, 0);
  content.writeInt32LE(Math.round(event.x), 4);
  content.writeInt32LE(Math.round(event.y), 8);
  content.writeUInt32LE(event.flags >>> 0, 12);
  content.writeInt32LE(Math.max(-2400, Math.min(2400, Math.round(event.data ?? 0))), 16);
  return message(5, content);
}

export function encodeDesktopKey(
  id: number,
  event: { vk: number; scan: number; flags: number }
): Buffer {
  const content = Buffer.alloc(12);
  content.writeUInt32LE(id >>> 0, 0);
  content.writeUInt16LE(event.vk & 0xffff, 4);
  content.writeUInt16LE(event.scan & 0xffff, 6);
  content.writeUInt32LE(event.flags >>> 0, 8);
  return message(6, content);
}

/** 解锁状态切入 Windows UAC 安全桌面（winsta0\Winlogon）时启动采集与鼠键注入 */
export function encodeStartSecureDesktop(options: {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}): Buffer {
  const content = Buffer.alloc(5);
  content.writeUInt16LE(options.maxWidth, 0);
  content.writeUInt16LE(options.maxHeight, 2);
  content.writeUInt8(options.quality, 4);
  return message(7, content);
}

export function encodeStopSecureDesktop(): Buffer {
  return message(8);
}

const ANSWERS = ['ready', 'refused', 'away'] as const;

function decode(body: Buffer): LockServiceEvent {
  switch (body[0]) {
    case 0x81:
      return {
        kind: 'hello',
        protocol: body.readUInt16LE(1),
        answer: ANSWERS[body.readUInt8(3)] ?? 'refused',
      };
    case 0x82:
      return {
        kind: 'frame',
        width: body.readUInt16LE(1),
        height: body.readUInt16LE(3),
        jpeg: body.subarray(5),
      };
    case 0x83:
      return {
        kind: 'key-result',
        id: body.readUInt32LE(1),
        sent: body.readUInt8(5) === 0,
        attemptsRemaining: body.readUInt8(6),
        retryAfterMs: body.readUInt32LE(7),
      };
    case 0x84:
      return { kind: 'unavailable' };
    case 0x86:
      return {
        kind: 'desktop-input-done',
        id: body.readUInt32LE(1),
        sent: body.readUInt8(5) === 1,
      };
    case 0x87:
      return { kind: 'secure-desktop-inactive' };
    default:
      throw new Error('Unknown message from the lock screen service.');
  }
}

/** 从字节流里拆出完整消息；格式不对就抛错，调用方断开连接 */
export class LockServiceReader {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): LockServiceEvent[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const events: LockServiceEvent[] = [];
    while (this.size >= 4) {
      const length = this.peek(4).readUInt32LE(0);
      if (length === 0 || length > MAX_MESSAGE) {
        throw new Error('Bad message length from the lock screen service.');
      }
      if (this.size < 4 + length) break;
      const all = this.peek(this.size);
      events.push(decode(all.subarray(4, 4 + length)));
      const rest = all.subarray(4 + length);
      this.chunks.splice(0, this.chunks.length, rest);
      this.size = rest.length;
    }
    return events;
  }

  /** 前 n 个字节连成一块；一帧由很多小块凑成，凑齐之前不反复拷贝 */
  private peek(n: number): Buffer {
    if (this.chunks[0].length < n) {
      this.chunks.splice(0, this.chunks.length, Buffer.concat(this.chunks));
    }
    return this.chunks[0];
  }
}
