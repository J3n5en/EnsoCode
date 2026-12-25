import { describe, expect, it } from 'vitest';
import { formatLinkDropLog, parsePhoneCommand } from './pairPolicy';

describe('手机命令白名单', () => {
  it('放行 snapshot', () => {
    expect(parsePhoneCommand({ type: 'snapshot' }).ok).toBe(true);
  });

  it('拒绝白名单外命令（包括已移除的精简版命令与任意命令）', () => {
    for (const cmd of [
      { type: 'prompt', sessionId: 's', text: 'hi' },
      { type: 'subscribe', sessionId: 's' },
      { type: 'set-approval-mode', sessionId: 's', mode: 'full' },
      { type: 'settings-write', key: 'providers' },
      { type: 'bot-send', chatId: 'c', text: 'hi', deliveryId: 'd' },
      { type: 'voice-chunk', requestId: 'r1', index: 0, data: 'AAAA' },
      {},
      null,
      'prompt',
    ]) {
      expect(parsePhoneCommand(cmd).ok, JSON.stringify(cmd)).toBe(false);
    }
  });

  it('push-subscribe 结构校验：endpoint 必须 https，keys 必填', () => {
    const sub = (over: Record<string, unknown> = {}) => ({
      type: 'push-subscribe',
      subscription: {
        endpoint: 'https://push.example.com/x',
        keys: { p256dh: 'k1', auth: 'k2' },
        ...over,
      },
    });
    expect(parsePhoneCommand(sub()).ok).toBe(true);
    expect(parsePhoneCommand(sub({ endpoint: 'http://evil/x' })).ok).toBe(false);
    expect(parsePhoneCommand(sub({ keys: { p256dh: 'k1' } })).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'push-subscribe' }).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'push-subscribe', subscription: 'x' }).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'push-unsubscribe' }).ok).toBe(true);
  });

  it('presence 结构校验：visible 必须是 boolean', () => {
    expect(parsePhoneCommand({ type: 'presence', visible: false }).ok).toBe(true);
    expect(parsePhoneCommand({ type: 'presence', visible: true }).ok).toBe(true);
    expect(parsePhoneCommand({ type: 'presence' }).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'presence', visible: 'no' }).ok).toBe(false);
  });
});

describe('直连信令帧校验', () => {
  it('放行 direct-offer / direct-ice / direct-close', () => {
    const ok = [
      { type: 'direct-offer', gen: 1, sdp: 'v=0\r\n' },
      {
        type: 'direct-ice',
        gen: 1,
        candidate: 'candidate:1 1 UDP 1 10.0.0.2 5000 typ host',
        sdpMid: '0',
      },
      { type: 'direct-ice', gen: 2, candidate: 'candidate:x', sdpMid: null },
      { type: 'direct-close', gen: 3 },
    ];
    for (const cmd of ok) expect(parsePhoneCommand(cmd).ok, JSON.stringify(cmd)).toBe(true);
  });

  it('gen 必须是非负整数，sdp/candidate 必须是有界字符串', () => {
    const bad = [
      { type: 'direct-offer', sdp: 'v=0' },
      { type: 'direct-offer', gen: -1, sdp: 'v=0' },
      { type: 'direct-offer', gen: 1.5, sdp: 'v=0' },
      { type: 'direct-offer', gen: 1 },
      { type: 'direct-offer', gen: 1, sdp: 'x'.repeat(16_385) },
      { type: 'direct-ice', gen: 1, sdpMid: '0' },
      { type: 'direct-ice', gen: 1, candidate: 'c', sdpMid: 5 },
      { type: 'direct-close' },
    ];
    for (const cmd of bad) expect(parsePhoneCommand(cmd).ok, JSON.stringify(cmd)).toBe(false);
  });

  it('放行 probe，nonce 必须是非负整数', () => {
    expect(parsePhoneCommand({ type: 'probe', nonce: 0 }).ok).toBe(true);
    expect(parsePhoneCommand({ type: 'probe', nonce: 7 }).ok).toBe(true);
    expect(parsePhoneCommand({ type: 'probe' }).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'probe', nonce: -1 }).ok).toBe(false);
    expect(parsePhoneCommand({ type: 'probe', nonce: 1.5 }).ok).toBe(false);
  });

  it('校验 link-diagnostics 断链上报并格式化日志', () => {
    const valid = {
      type: 'link-diagnostics',
      drops: [
        {
          id: 'd-1',
          at: Date.UTC(2026, 0, 1, 12, 0, 0),
          cause: 'background-abort',
          transport: 'quic',
          code: 1006,
          posixError: 53,
          detail: 'read-hdr:ECONNABORTED',
        },
      ],
    };
    const parsed = parsePhoneCommand(valid);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.command.type === 'link-diagnostics') {
      const line = formatLinkDropLog('iPhone', parsed.command.drops[0]!);
      expect(line).toContain('phone-link-drop');
      expect(line).toContain('transport=quic');
      expect(line).toContain('cause=background-abort');
      expect(line).toContain('posix=53');
    }

    for (const bad of [
      { type: 'link-diagnostics', drops: [] },
      { type: 'link-diagnostics', drops: 'nope' },
      {
        type: 'link-diagnostics',
        drops: [{ id: 'd1', at: 1, cause: 'heartbeat', transport: 'tcp' }],
      },
      // 超出 Date 范围的时间戳会让格式化日志抛错
      {
        type: 'link-diagnostics',
        drops: [{ id: 'd1', at: 1e300, cause: 'heartbeat', transport: 'wss' }],
      },
      {
        type: 'link-diagnostics',
        drops: [{ id: 'd1', at: 1, cause: 'x\n[pair] forged', transport: 'wss' }],
      },
      {
        type: 'link-diagnostics',
        drops: Array.from({ length: 51 }, (_, i) => ({
          id: `d-${i}`,
          at: i,
          cause: 'heartbeat',
          transport: 'wss',
        })),
      },
    ]) {
      expect(parsePhoneCommand(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
