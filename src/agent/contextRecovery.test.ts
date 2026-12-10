import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBoundedRecoveryHistory,
  createContextRecoveryStore,
  DEFAULT_RECOVERY_MAX_BYTES,
  DEFAULT_RECOVERY_MAX_MESSAGES,
  type RecoveryHistoryMessage,
  slicePriorHistoryMessages,
} from './contextRecovery';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-context-recovery-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildBoundedRecoveryHistory', () => {
  it('filters non-dialog roles and serializes stably with default limits', () => {
    const messages: RecoveryHistoryMessage[] = [
      { id: 's1', role: 'system', content: 'system prompt' },
      { id: 'u1', role: 'user', content: 'Hello' },
      {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'hidden' },
          { type: 'text', text: 'Hi there' },
        ],
      },
      { id: 't1', role: 'toolResult', content: 'tool output' },
      { id: 'u2', role: 'user', content: '   ' },
      { id: 'u3', role: 'user', content: [{ type: 'text', text: 'Follow up' }] },
    ];

    const first = buildBoundedRecoveryHistory(messages);
    const second = buildBoundedRecoveryHistory(messages);

    expect(first).toEqual(second);
    expect(first.truncated).toBe(false);
    expect(first.totalCount).toBe(3);
    expect(first.includedCount).toBe(3);
    expect(first.text).toBe('User:\nHello\n\nAssistant:\nHi there\n\nUser:\nFollow up');
    expect(first.byteLength).toBe(Buffer.byteLength(first.text, 'utf8'));
    expect(DEFAULT_RECOVERY_MAX_MESSAGES).toBe(200);
    expect(DEFAULT_RECOVERY_MAX_BYTES).toBe(64 * 1024);
  });

  it('caps history by maxMessages and keeps the most recent messages', () => {
    const messages: RecoveryHistoryMessage[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `m-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${idx}`,
    }));

    const result = buildBoundedRecoveryHistory(messages, { maxMessages: 3, maxBytes: 64 * 1024 });

    expect(result.truncated).toBe(true);
    expect(result.totalCount).toBe(10);
    expect(result.includedCount).toBe(3);
    expect(result.text).toContain('...[earlier conversation truncated]...');
    expect(result.text).not.toContain('msg-6');
    expect(result.text).toContain('msg-7');
    expect(result.text).toContain('msg-8');
    expect(result.text).toContain('msg-9');
  });

  it('caps history strictly by UTF-8 maxBytes without corrupting multi-byte characters', () => {
    const messages: RecoveryHistoryMessage[] = [
      { id: 'm1', role: 'user', content: '中文消息一'.repeat(20) },
      { id: 'm2', role: 'assistant', content: '🚀回复内容二'.repeat(20) },
      { id: 'm3', role: 'user', content: '最后一条中文与表情🎉测试' },
    ];

    const maxBytes = 120;
    const result = buildBoundedRecoveryHistory(messages, { maxMessages: 200, maxBytes });

    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBe(Buffer.byteLength(result.text, 'utf8'));
    expect(result.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(result.text).toContain('最后一条中文与表情🎉测试');
    expect(result.text).not.toContain('\uFFFD');
  });

  it('tail-clips a single oversized message cleanly within maxBytes', () => {
    const messages: RecoveryHistoryMessage[] = [
      { id: 'big', role: 'user', content: `${'A'.repeat(200)}你好世界🎉` },
    ];

    const result = buildBoundedRecoveryHistory(messages, { maxMessages: 200, maxBytes: 80 });

    expect(result.truncated).toBe(true);
    expect(result.includedCount).toBe(1);
    expect(result.byteLength).toBeLessThanOrEqual(80);
    expect(result.text.endsWith('你好世界🎉')).toBe(true);
    expect(result.text).not.toContain('\uFFFD');
  });

  it('respects boundaryMessageId when present and falls back when absent', () => {
    const messages: RecoveryHistoryMessage[] = [
      { id: 'm1', role: 'user', content: 'turn 1' },
      { id: 'm2', role: 'assistant', content: 'reply 1' },
      { id: 'm3', role: 'user', content: 'turn 2 after boundary' },
    ];

    const bounded = buildBoundedRecoveryHistory(messages, { boundaryMessageId: 'm2' });
    expect(bounded.includedCount).toBe(2);
    expect(bounded.text).toContain('reply 1');
    expect(bounded.text).not.toContain('turn 2 after boundary');

    const fallback = buildBoundedRecoveryHistory(messages, { boundaryMessageId: 'missing-id' });
    expect(fallback.includedCount).toBe(3);
    expect(fallback.text).toContain('turn 2 after boundary');
  });

  it('handles zero limits safely', () => {
    const messages: RecoveryHistoryMessage[] = [{ id: 'm1', role: 'user', content: 'hello' }];
    expect(buildBoundedRecoveryHistory(messages, { maxMessages: 0 })).toEqual({
      text: '',
      includedCount: 0,
      totalCount: 1,
      truncated: true,
      byteLength: 0,
    });
    expect(buildBoundedRecoveryHistory(messages, { maxBytes: 0 })).toEqual({
      text: '',
      includedCount: 0,
      totalCount: 1,
      truncated: true,
      byteLength: 0,
    });
  });
});

describe('slicePriorHistoryMessages', () => {
  it('excludes trailing user prompts while keeping prior dialog', () => {
    const messages: RecoveryHistoryMessage[] = [
      { role: 'user', content: 'old q' },
      { role: 'assistant', content: 'old a' },
      { role: 'user', content: 'current q' },
    ];
    expect(slicePriorHistoryMessages(messages)).toEqual([
      { role: 'user', content: 'old q' },
      { role: 'assistant', content: 'old a' },
    ]);
  });

  it('returns empty array when only trailing user messages exist', () => {
    expect(slicePriorHistoryMessages([{ role: 'user', content: 'first' }])).toEqual([]);
  });
});

describe('ContextRecoveryStore', () => {
  it('supports idempotent preparePayload replay until ack receives a valid native session ID', () => {
    let clock = 1000;
    const store = createContextRecoveryStore({ now: () => (clock += 10) });

    const boundary = store.markPending({
      sessionId: 'enso-s1',
      fromHarness: 'pi',
      toHarness: 'agy',
      boundaryMessageId: 'msg-2',
    });
    expect(boundary).toEqual({
      sessionId: 'enso-s1',
      fromHarness: 'pi',
      toHarness: 'agy',
      boundaryMessageId: 'msg-2',
      createdAt: 1010,
      attemptCount: 0,
    });

    const history: RecoveryHistoryMessage[] = [
      { id: 'msg-1', role: 'user', content: 'Summarize repo' },
      { id: 'msg-2', role: 'assistant', content: 'Done summarizing.' },
    ];

    // Target harness mismatch should not consume or return payload
    expect(store.preparePayload('enso-s1', history, { toHarness: 'cursorSdk' })).toBeUndefined();
    expect(store.getPending('enso-s1')?.attemptCount).toBe(0);

    // Attempt 1 (simulating startup failure / timeout afterwards)
    const first = store.preparePayload('enso-s1', history, { toHarness: 'agy' });
    expect(first).toBeDefined();
    expect(first?.boundary.attemptCount).toBe(1);
    expect(first?.promptBlock).toContain(
      '<context_recovery from_harness="pi" to_harness="agy" boundary_message_id="msg-2" attempt="1">'
    );
    expect(first?.promptBlock).toContain('Done summarizing.');
    expect(store.hasPending('enso-s1')).toBe(true);

    // Attempt 2 (idempotent replay because no ack happened)
    const second = store.preparePayload('enso-s1', history, { toHarness: 'agy' });
    expect(second?.boundary.attemptCount).toBe(2);
    expect(second?.history.text).toBe(first?.history.text);
    expect(store.hasPending('enso-s1')).toBe(true);

    // Empty native session id must NOT clear pending record
    expect(store.ack('enso-s1', '')).toBe(false);
    expect(store.ack('enso-s1', '   ')).toBe(false);
    expect(store.hasPending('enso-s1')).toBe(true);

    // Valid native session id clears pending record
    expect(store.ack('enso-s1', 'agy-native-99')).toBe(true);
    expect(store.hasPending('enso-s1')).toBe(false);
    expect(store.preparePayload('enso-s1', history, { toHarness: 'agy' })).toBeUndefined();
    expect(store.ack('enso-s1', 'agy-native-99')).toBe(false);
  });

  it('persists atomically to JSON on disk and survives simulated process crash/restart', () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'nested', 'context-recovery.json');

    const beforeCrash = createContextRecoveryStore({ filePath, now: () => 5000 });
    beforeCrash.markPending({
      sessionId: 'enso-s2',
      fromHarness: 'agy',
      toHarness: 'cursorSdk',
      boundaryMessageId: 'msg-10',
      fromAccount: 'acct-a',
      toAccount: 'acct-b',
    });

    const history: RecoveryHistoryMessage[] = [
      { id: 'msg-9', role: 'user', content: 'Fix bug' },
      { id: 'msg-10', role: 'assistant', content: 'Patch prepared' },
    ];
    const attempt1 = beforeCrash.preparePayload('enso-s2', history, { toHarness: 'cursorSdk' });
    expect(attempt1?.boundary.attemptCount).toBe(1);

    // Verify atomic write left no lingering temp files
    const siblings = fs.readdirSync(path.dirname(filePath));
    expect(siblings).toEqual(['context-recovery.json']);

    // Simulate process restart by instantiating a new store from the same file
    const afterCrash = createContextRecoveryStore({ filePath, now: () => 6000 });
    expect(afterCrash.hasPending('enso-s2')).toBe(true);
    expect(afterCrash.getPending('enso-s2')).toEqual({
      sessionId: 'enso-s2',
      fromHarness: 'agy',
      toHarness: 'cursorSdk',
      boundaryMessageId: 'msg-10',
      createdAt: 5000,
      attemptCount: 1,
      fromAccount: 'acct-a',
      toAccount: 'acct-b',
      lastAttemptAt: 5000,
    });

    const attempt2 = afterCrash.preparePayload('enso-s2', history, { toHarness: 'cursorSdk' });
    expect(attempt2?.boundary.attemptCount).toBe(2);
    expect(attempt2?.promptBlock).toContain('from_account="acct-a" to_account="acct-b"');

    expect(afterCrash.ack('enso-s2', 'cursor-agent-42')).toBe(true);

    const afterAckRestart = createContextRecoveryStore({ filePath });
    expect(afterAckRestart.hasPending('enso-s2')).toBe(false);
    expect(afterAckRestart.listPending()).toEqual([]);
  });

  it('ignores malformed JSON on disk and validates markPending inputs', () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'broken.json');
    fs.writeFileSync(filePath, '{not valid json', 'utf8');

    const store = createContextRecoveryStore({ filePath });
    expect(store.listPending()).toEqual([]);

    expect(() =>
      store.markPending({ sessionId: '  ', fromHarness: 'pi', toHarness: 'agy' })
    ).toThrow(/sessionId/);
    expect(() => store.markPending({ sessionId: 's1', fromHarness: '', toHarness: 'agy' })).toThrow(
      /fromHarness/
    );
    expect(() => store.markPending({ sessionId: 's1', fromHarness: 'pi', toHarness: '' })).toThrow(
      /toHarness/
    );
  });
});
