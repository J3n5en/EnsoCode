import { describe, expect, it } from 'vitest';
import { OwnerSubmitLimiter, ownerSubmitText, parseOwnerSubmit } from './ownerSubmit';

describe('parseOwnerSubmit', () => {
  it('收下摘要、表单 id 与 payload 的 JSON', () => {
    expect(
      parseOwnerSubmit({ summary: ' 发周报 ', formId: 'weekly', payload: { a: [1] } })
    ).toEqual({
      ok: true,
      value: { summary: '发周报', formId: 'weekly', payloadJson: '{"a":[1]}' },
    });
    expect(parseOwnerSubmit({ summary: 'x' })).toEqual({
      ok: true,
      value: { summary: 'x', payloadJson: 'null' },
    });
  });

  it('payload 以 32K 字符为界：刚好 32K 收，多一个字拒', () => {
    // JSON 字符串两侧各一个引号
    const fits = 'x'.repeat(32 * 1024 - 2);
    expect(parseOwnerSubmit({ summary: 's', payload: fits }).ok).toBe(true);
    expect(parseOwnerSubmit({ summary: 's', payload: `${fits}x` })).toEqual({
      ok: false,
      error: 'payload 超过 32K 字符',
    });
    // 多字节字符按字符数算，与 session.inject 正文一致
    expect(parseOwnerSubmit({ summary: 's', payload: '汉'.repeat(32 * 1024 - 2) }).ok).toBe(true);
  });

  it('坏输入一律拒绝', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const bad of [
      null,
      [],
      'x',
      {},
      { summary: '  ' },
      { summary: 'x'.repeat(201) },
      { summary: 3 },
      { summary: 's', formId: '' },
      { summary: 's', formId: 'f'.repeat(129) },
      { summary: 's', formId: 1 },
      { summary: 's', payload: circular },
      { summary: 's', payload: 1n },
    ])
      expect(
        parseOwnerSubmit(bad).ok,
        JSON.stringify(bad, (_k, v) =>
          typeof v === 'bigint' ? 'n' : v === circular ? '[circular]' : v
        )
      ).toBe(false);
  });
});

describe('ownerSubmitText', () => {
  it('正文同时带确认条原文、按钮与数据，方便秘书核对', () => {
    expect(
      ownerSubmitText({
        pluginName: '看板',
        summary: '发周报',
        formId: 'weekly',
        payloadJson: '{"a":1}',
      })
    ).toBe(
      [
        '用户在宿主确认条上亲手点了「发送」，把插件「看板」页面里的内容提交给秘书。',
        '确认条原文：提交给秘书：发周报 ［发送］［取消］',
        '表单：weekly',
        '数据（JSON，由插件页面提供）：',
        '{"a":1}',
      ].join('\n')
    );
  });
});

describe('OwnerSubmitLimiter', () => {
  it('每个插件一分钟最多 5 次，窗口滑过后恢复，插件之间互不影响', () => {
    let now = 0;
    const limiter = new OwnerSubmitLimiter(() => now);
    const admitted = Array.from({ length: 6 }, () => limiter.admit('a.b'));
    expect(admitted).toEqual([true, true, true, true, true, false]);
    expect(limiter.admit('c.d')).toBe(true);
    now = 59_999;
    expect(limiter.admit('a.b')).toBe(false);
    now = 60_000;
    expect(limiter.admit('a.b')).toBe(true);
  });
});
