import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestSessionJsonl, loadLedger, usageLedgerDir } from './ledgerStore';

const dispatched = vi.hoisted(() => new Set<string>());
vi.mock('./dispatched', () => ({ secretaryDispatchedFiles: () => dispatched }));

describe('usage ledger store', () => {
  let root: string;
  let sessionDir: string;

  const assistant = (id: string, input: number) =>
    JSON.stringify({
      type: 'message',
      id,
      timestamp: '2026-09-03T00:00:00.000Z',
      message: {
        role: 'assistant',
        model: 'm',
        timestamp: Date.parse('2026-09-03T00:00:00.000Z'),
        usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
    });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-ledger-'));
    sessionDir = path.join(root, 'sessions');
    fs.mkdirSync(sessionDir);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('ingest 把 jsonl 快照写到 sessions 的同级 usage-ledger，不写进 sessions', async () => {
    const file = path.join(sessionDir, 'a.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id: 'sid', cwd: '/p/demo' })}\n${JSON.stringify(
        {
          type: 'message',
          id: 'e1',
          timestamp: '2026-09-03T00:00:00.000Z',
          message: {
            role: 'assistant',
            model: 'm',
            timestamp: Date.parse('2026-09-03T00:00:00.000Z'),
            usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        }
      )}\n`
    );
    await ingestSessionJsonl(sessionDir, file);
    expect(fs.existsSync(path.join(sessionDir, 'sid.json'))).toBe(false);
    const loaded = await loadLedger(sessionDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.sessionId).toBe('sid');
    expect(loaded[0]?.records[0]?.id).toBe('e1');
    expect(loaded[0]?.records[0]?.input).toBe(3);
    expect(usageLedgerDir(sessionDir)).toBe(path.join(root, 'usage-ledger'));
  });

  it('jsonl 已删除时 ingest 不抛，已有账本仍能 load', async () => {
    const file = path.join(sessionDir, 'a.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id: 'sid', cwd: '/p/demo' })}\n`
    );
    await ingestSessionJsonl(sessionDir, file);
    fs.rmSync(file);
    await expect(ingestSessionJsonl(sessionDir, file)).resolves.toBeUndefined();
    expect(await loadLedger(sessionDir)).toHaveLength(1);
  });

  it('重复 load 时反映账本的覆盖与删除', async () => {
    const file = path.join(sessionDir, 'a.jsonl');
    const head = JSON.stringify({ type: 'session', version: 3, id: 'sid', cwd: '/p/demo' });
    fs.writeFileSync(file, `${head}\n${assistant('e1', 3)}\n`);
    await ingestSessionJsonl(sessionDir, file);
    expect((await loadLedger(sessionDir))[0]?.records).toHaveLength(1);

    fs.writeFileSync(file, `${head}\n${assistant('e1', 3)}\n${assistant('e2', 5)}\n`);
    await ingestSessionJsonl(sessionDir, file);
    expect((await loadLedger(sessionDir))[0]?.records.map((r) => r.id)).toEqual(['e1', 'e2']);

    fs.rmSync(path.join(usageLedgerDir(sessionDir), 'sid.json'));
    expect(await loadLedger(sessionDir)).toEqual([]);
  });

  it('记下用户发言时间但不记内容；委派与秘书派出的会话记为空', async () => {
    const ts = Date.parse('2026-09-03T00:00:00.000Z');
    const user = (offset: number, content: string) =>
      JSON.stringify({
        type: 'message',
        message: { role: 'user', timestamp: ts + offset, content },
      });
    const save = async (name: string, texts: string[]) => {
      const file = path.join(sessionDir, `${name}.jsonl`);
      const header = JSON.stringify({ type: 'session', id: name, cwd: '/p/demo' });
      const lines = [header, ...texts.map((text, i) => user(i, text)), assistant(name, 1)];
      fs.writeFileSync(file, lines.join('\n'));
      await ingestSessionJsonl(sessionDir, file);
    };
    dispatched.add('sec.jsonl');
    await save('mine', ['私密内容', '<agent-notification>\nx\n</agent-notification>', '再来']);
    await save('child', ['<role>\nscout\n</role>\n\n查一下', '继续']);
    await save('sec', ['请完成任务']);
    fs.writeFileSync(
      path.join(usageLedgerDir(sessionDir), 'old.json'),
      JSON.stringify({ sessionId: 'old', project: '', records: [] })
    );

    const saved = new Map((await loadLedger(sessionDir)).map((s) => [s.sessionId, s.ownSentAt]));
    expect(saved.get('mine')).toEqual([ts, ts + 2]);
    expect(saved.get('child')).toEqual([]);
    expect(saved.get('sec')).toEqual([]);
    expect(saved.get('old')).toBeUndefined();
    const raw = fs.readFileSync(path.join(usageLedgerDir(sessionDir), 'mine.json'), 'utf8');
    expect(raw).not.toContain('私密内容');
  });

  it('从用户对话分叉出的子代理：开头是父会话的原话，也不算用户的会话', async () => {
    const ts = Date.parse('2026-09-03T00:00:00.000Z');
    const user = (offset: number, content: string) => ({
      type: 'message',
      message: { role: 'user', timestamp: ts + offset, content },
    });
    const file = path.join(sessionDir, 'forked.jsonl');
    const lines = [
      { type: 'session', id: 'forked', cwd: '/p/demo' },
      user(0, '父会话里用户的话'),
      { type: 'custom', customType: 'enso-fork-prefix', data: { count: 1 } },
      user(1, '<role>\nscout\n</role>\n\n<fork_context>\nx\n</fork_context>\n\n查一下'),
      user(2, '再查一处'),
    ];
    fs.writeFileSync(
      file,
      [...lines.map((line) => JSON.stringify(line)), assistant('forked', 1)].join('\n')
    );
    await ingestSessionJsonl(sessionDir, file);
    expect((await loadLedger(sessionDir))[0]?.ownSentAt).toEqual([]);
  });
});
