import { describe, expect, it } from 'vitest';
import {
  classifyLinkDrop,
  extractPosixError,
  formatLinkDropLines,
  type JournalStorageLike,
  LinkDropJournal,
  linkDropStorageKey,
} from './linkDropJournal';

function memoryStorage(): JournalStorageLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value);
    },
    removeItem: (key) => {
      raw.delete(key);
    },
  };
}

describe('LinkDropJournal', () => {
  it('提取原生 iOS POSIX 错误码并按原因分类（53 后台冻结 / 12 内存不足 / 50 断网 / 超时）', () => {
    expect(extractPosixError('read-hdr:cause=background-abort,posix=53,detail=ECONNABORTED')).toBe(
      53
    );
    expect(extractPosixError('quic-failed:POSIXErrorCode(rawValue: 12): ENOMEM')).toBe(12);
    expect(extractPosixError('group-waiting:POSIXErrorCode(50)')).toBe(50);

    expect(
      classifyLinkDrop({
        code: 1006,
        reason: 'read-hdr:POSIXErrorCode(rawValue: 53): Software caused connection abort',
        transport: 'quic',
        wasOpen: true,
      })
    ).toMatchObject({ cause: 'background-abort', posixError: 53 });

    expect(
      classifyLinkDrop({
        code: 1006,
        reason: 'quic-failed:POSIXErrorCode(rawValue: 50): Network is down',
        transport: 'quic',
        wasOpen: false,
      })
    ).toMatchObject({ cause: 'network-change', posixError: 50 });

    expect(
      classifyLinkDrop({
        code: 1006,
        reason: 'startup-deadline:cause=handshake,detail=timeout(5000ms)',
        transport: 'quic',
        wasOpen: false,
      })
    ).toMatchObject({ cause: 'handshake' });
  });

  it('持久化环形缓冲（上限 50）、跨重启保留未上报条目并在 markUploaded 后不重复上报', () => {
    const storage = memoryStorage();
    let seq = 0;
    const journal1 = new LinkDropJournal('pair-1', {
      storage,
      maxEntries: 3,
      now: () => 1_700_000_000_000 + seq * 1000,
      generateId: () => `d-${++seq}`,
    });

    journal1.record({ cause: 'heartbeat', transport: 'wss', code: 1006 });
    journal1.record({ cause: 'quic-fallback', transport: 'quic', detail: 'posix=12' });
    journal1.record({ cause: 'network-change', transport: 'wss', detail: 'online' });
    journal1.record({ cause: 'background-abort', transport: 'quic', posixError: 53 });

    // 环形缓冲只保留最近 3 条
    expect(journal1.entries().map((e) => e.id)).toEqual(['d-2', 'd-3', 'd-4']);
    expect(journal1.entries()[0]?.posixError).toBe(12);

    // 模拟重启加载
    const journal2 = new LinkDropJournal('pair-1', { storage, maxEntries: 3 });
    expect(journal2.pendingUpload().map((e) => e.id)).toEqual(['d-2', 'd-3', 'd-4']);

    const reports = journal2.toReports();
    expect(reports).toHaveLength(3);
    journal2.markUploaded(['d-2', 'd-3']);
    expect(journal2.pendingUpload().map((e) => e.id)).toEqual(['d-4']);

    // 再次加载仍记住已上报状态
    const journal3 = new LinkDropJournal('pair-1', { storage, maxEntries: 3 });
    expect(journal3.pendingUpload().map((e) => e.id)).toEqual(['d-4']);

    const lines = formatLinkDropLines(journal3.entries());
    expect(lines[2]).toContain('quic background-abort posix=53');

    journal3.clear();
    expect(storage.raw.has(linkDropStorageKey('pair-1'))).toBe(false);
  });
});
