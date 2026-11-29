import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionMetadataStore } from './sessionMetadata';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-meta-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (pluginId: string) => join(root, 'session-metadata', `${pluginId}.json`);

describe('SessionMetadataStore', () => {
  it('按插件隔离读写，换个实例读回落盘的值', () => {
    const store = new SessionMetadataStore(root);
    expect(store.get('a.b', 's1')).toBeNull();
    expect(store.set('a.b', 's1', { pr: 7, tags: ['x'] })).toEqual({ ok: true });
    expect(store.set('a.b', 's2', 'plain')).toEqual({ ok: true });
    expect(store.set('c.d', 's1', 1)).toEqual({ ok: true });
    const reopened = new SessionMetadataStore(root);
    expect(reopened.get('a.b', 's1')).toEqual({ pr: 7, tags: ['x'] });
    expect(reopened.list('a.b')).toEqual({ s1: { pr: 7, tags: ['x'] }, s2: 'plain' });
    expect(reopened.list('c.d')).toEqual({ s1: 1 });
    expect(JSON.parse(readFileSync(file('a.b'), 'utf8'))).toEqual({
      version: 1,
      sessions: { s1: { pr: 7, tags: ['x'] }, s2: 'plain' },
    });
  });

  it('null 删除，删空后不留文件', () => {
    const store = new SessionMetadataStore(root);
    store.set('a.b', 's1', true);
    expect(store.set('a.b', 's1', null)).toEqual({ ok: true });
    expect(store.get('a.b', 's1')).toBeNull();
    expect(existsSync(file('a.b'))).toBe(false);
    expect(store.set('a.b', 'never', null)).toEqual({ ok: true });
  });

  it('单会话 8KB、每插件 1MB，超出报 TOO_LARGE 且不改原值', () => {
    const store = new SessionMetadataStore(root);
    expect(store.set('a.b', 's1', 'x'.repeat(8 * 1024 - 2))).toEqual({ ok: true });
    expect(store.set('a.b', 's1', 'x'.repeat(8 * 1024 - 1))).toMatchObject({
      ok: false,
      code: 'TOO_LARGE',
    });
    expect(store.get('a.b', 's1')).toBe('x'.repeat(8 * 1024 - 2));
    const chunk = 'y'.repeat(8000);
    let failedAt = -1;
    for (let i = 0; i < 200; i += 1) {
      const result = store.set('a.b', `k${i}`, chunk);
      if (!result.ok) {
        expect(result.code).toBe('TOO_LARGE');
        failedAt = i;
        break;
      }
    }
    expect(failedAt).toBeGreaterThan(100);
    expect(store.get('a.b', `k${failedAt}`)).toBeNull();
    expect(readFileSync(file('a.b')).byteLength).toBeLessThanOrEqual(1024 * 1024);
  });

  it('不能序列化的值报 INVALID_ARGS', () => {
    const store = new SessionMetadataStore(root);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(store.set('a.b', 's1', cyclic)).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(store.set('a.b', 's1', () => 1)).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(store.set('a.b', 's1', 1n)).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(store.set('../x', 's1', 1)).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
  });

  it('删会话时清掉所有插件里的这个键，含还没加载过的文件', () => {
    new SessionMetadataStore(root).set('c.d', 'gone', 2);
    const store = new SessionMetadataStore(root);
    store.set('a.b', 'gone', 1);
    store.set('a.b', 'kept', 1);
    store.forgetSession('gone');
    expect(store.list('a.b')).toEqual({ kept: 1 });
    expect(store.list('c.d')).toEqual({});
    expect(new SessionMetadataStore(root).list('a.b')).toEqual({ kept: 1 });
    expect(existsSync(file('c.d'))).toBe(false);
  });

  it('删会话时某个插件写盘失败不抛，其余插件照删', () => {
    const store = new SessionMetadataStore(root);
    store.set('a.b', 'gone', 1);
    store.set('a.b', 'kept', 1);
    store.set('c.d', 'gone', 2);
    // 临时文件位置被目录占住，a.b 的写入必然失败
    mkdirSync(`${file('a.b')}.${process.pid}.tmp`);
    expect(() => store.forgetSession('gone')).not.toThrow();
    expect(store.list('a.b')).toEqual({ gone: 1, kept: 1 });
    expect(store.list('c.d')).toEqual({});
    expect(existsSync(file('c.d'))).toBe(false);
  });

  it('文件超过 1MB 时仍能删除', () => {
    mkdirSync(join(root, 'session-metadata'), { recursive: true });
    const big = 'x'.repeat(1024 * 1024 + 10);
    writeFileSync(file('a.b'), JSON.stringify({ version: 1, sessions: { s1: big, s2: 1 } }));
    const store = new SessionMetadataStore(root);
    expect(store.set('a.b', 's2', 2)).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(store.set('a.b', 's2', null)).toEqual({ ok: true });
    expect(store.set('a.b', 's1', null)).toEqual({ ok: true });
    expect(existsSync(file('a.b'))).toBe(false);
  });

  it('remove 删掉插件文件；坏文件按空处理', () => {
    const store = new SessionMetadataStore(root);
    store.set('a.b', 's1', 1);
    store.remove('a.b');
    expect(existsSync(file('a.b'))).toBe(false);
    expect(store.get('a.b', 's1')).toBeNull();
    mkdirSync(join(root, 'session-metadata'), { recursive: true });
    writeFileSync(file('e.f'), '{not json');
    expect(new SessionMetadataStore(root).list('e.f')).toEqual({});
  });
});
