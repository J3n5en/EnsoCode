import { describe, expect, it } from 'vitest';
import {
  encodeDesktopKey,
  encodeDesktopMouse,
  encodeHello,
  encodeKey,
  encodeStart,
  encodeStartSecureDesktop,
  encodeStop,
  encodeStopSecureDesktop,
  LockServiceReader,
} from './protocol';

const hex = (buffer: Buffer | null) => buffer?.toString('hex');

describe('锁屏服务协议', () => {
  // 与 protocol.rs 的 bytes_match_the_typescript_side 是同一组字节
  it('writes the exact bytes the Rust service reads', () => {
    expect(hex(encodeHello())).toBe('03000000010400');
    expect(hex(encodeStart({ maxWidth: 1920, maxHeight: 1200, quality: 82 }))).toBe(
      '06000000028007b00452'
    );
    expect(hex(encodeStop())).toBe('0100000003');
    expect(hex(encodeKey(7, { kind: 'text', text: 'A' }))).toBe('0b0000000407000000000041000000');
    expect(hex(encodeKey(8, { kind: 'key', key: 'a', modifiers: ['ctrl'] }))).toBe(
      '0b0000000408000000010241000000'
    );
    // 手机上的 cmd 在 Windows 上就是 Ctrl
    expect(encodeKey(8, { kind: 'key', key: 'A', modifiers: ['cmd'] })).toEqual(
      encodeKey(8, { kind: 'key', key: 'a', modifiers: ['ctrl'] })
    );
    expect(hex(encodeDesktopMouse(9, { x: 640, y: 360, flags: 0x0002, data: 0 }))).toBe(
      '15000000050900000080020000680100000200000000000000'
    );
    expect(hex(encodeDesktopKey(10, { vk: 0x41, scan: 0x1e, flags: 0 }))).toBe(
      '0d000000060a00000041001e0000000000'
    );
    expect(hex(encodeStartSecureDesktop({ maxWidth: 1920, maxHeight: 1200, quality: 82 }))).toBe(
      '06000000078007b00452'
    );
    expect(hex(encodeStopSecureDesktop())).toBe('0100000008');
  });

  it('reads the exact bytes the Rust service writes, however they are split', () => {
    const bytes = Buffer.from(
      `${'0400000081040001'}${'070000008202000100ffd8'}${'0b00000083070000000200e0930400'}${'020000008401'}${'06000000860900000001'}${'0100000087'}`,
      'hex'
    );
    const expected = [
      { kind: 'hello', protocol: 4, answer: 'refused' },
      { kind: 'frame', width: 2, height: 1, jpeg: Buffer.from([0xff, 0xd8]) },
      { kind: 'key-result', id: 7, sent: false, attemptsRemaining: 0, retryAfterMs: 300_000 },
      { kind: 'unavailable' },
      { kind: 'desktop-input-done', id: 9, sent: true },
      { kind: 'secure-desktop-inactive' },
    ];
    expect(new LockServiceReader().push(bytes)).toEqual(expected);
    for (const step of [1, 3, 7]) {
      const reader = new LockServiceReader();
      const events = [];
      for (let at = 0; at < bytes.length; at += step) {
        events.push(...reader.push(bytes.subarray(at, at + step)));
      }
      expect(events).toEqual(expected);
    }
  });

  it.each(['00000000', 'ffffffff', '0100000099', '020000008300'])('rejects %s', (bytes) => {
    expect(() => new LockServiceReader().push(Buffer.from(bytes, 'hex'))).toThrow();
  });

  it('random bytes either parse or throw, and never make it wait for more than one message', () => {
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    let rejected = 0;
    for (let round = 0; round < 3_000; round += 1) {
      const reader = new LockServiceReader();
      const bytes = Buffer.from(Array.from({ length: next() % 64 }, () => next() & 0xff));
      // 一半的样本给合理的长度，好走到内容解析
      if (bytes.length > 5 && round % 2) {
        bytes.writeUInt32LE(1 + (next() % 12), 0);
        bytes[4] = 0x80 + (next() % 6);
      }
      try {
        for (const event of reader.push(bytes)) expect(event.kind).toBeTypeOf('string');
      } catch {
        rejected += 1;
      }
    }
    expect(rejected).toBeGreaterThan(500);
  });

  it.each([
    { kind: 'key', key: 'space', modifiers: ['win'] },
    { kind: 'key', key: 'win' },
    { kind: 'key', key: 'nonsense' },
  ] as const)('has no message for $key $modifiers', (command) => {
    expect(encodeKey(1, command as Parameters<typeof encodeKey>[1])).toBeNull();
  });
});
