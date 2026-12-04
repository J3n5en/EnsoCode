import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemorySpaceContext } from '../memory/space';
import { MemoryV2Service } from './service';
import type { MemoryV2Store } from './store';

const BOT_ID = 'b0000000-0000-4000-8000-000000000001';
const CHAT_ID = 'c0000000-0000-4000-8000-000000000002';
/** 三个项目 + 一个 global 会话都含这些词，泄漏就会命中 */
const QUERY = '公证 Apple ID 密码过期';

const tempDirs: string[] = [];

function makeUserData(): { userData: string; sessionsDir: string } {
  const userData = fs.mkdtempSync(path.join(tmpdir(), 'enso-mem-session-scope-'));
  tempDirs.push(userData);
  const sessionsDir = path.join(userData, 'agent', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  return { userData, sessionsDir };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeService(userData: string, sessionsDir: string): MemoryV2Service {
  return new MemoryV2Service({
    memoryRoot: () => path.join(userData, 'memory'),
    sessionsDir: () => sessionsDir,
    llmResolver: async () => null,
    transcriptReader: async () => [],
    onChanged: () => {},
    isAutoDreamEnabled: () => false,
  });
}

function writeTranscript(sessionsDir: string, sessionId: string, detail: string): string {
  const file = path.join(sessionsDir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session',
        id: sessionId,
        timestamp: new Date().toISOString(),
        cwd: `/work/${detail}`,
      }),
      JSON.stringify({
        type: 'message',
        id: 'e1',
        message: {
          role: 'user',
          content: `${detail}: 上次公证报错是 Apple ID 密码过期，重新生成 app-specific password 后通过。`,
        },
      }),
    ].join('\n'),
    'utf8'
  );
  return file;
}

/** session_cursors 登记「这场会话属于哪个空间」，与真实蒸馏路径同一张表 */
function registerSession(
  store: MemoryV2Store,
  sessionId: string,
  spaceId: string,
  filePath: string
): void {
  store.db
    .prepare(
      `INSERT INTO session_cursors (session_id, space_id, session_file, updated_at)
       VALUES (?, ?, ?, ?)`
    )
    .run(sessionId, spaceId, filePath, new Date().toISOString());
}

async function searchHits(
  svc: MemoryV2Service,
  ctx: MemorySpaceContext
): Promise<{ sessionId: string }[]> {
  const result = (await svc.invokeTool('session_search', { query: QUERY, limit: 15 }, ctx)) as {
    hits: { sessionId: string }[];
  };
  return result.hits;
}

describe('session_search 的项目隔离', () => {
  it('项目会话只搜到本项目与 global 的原文，看不到别的项目', async () => {
    const { userData, sessionsDir } = makeUserData();
    const svc = makeService(userData, sessionsDir);
    const store = svc.getStore();
    const fileA = writeTranscript(sessionsDir, 'sess-a', 'projectA');
    const fileB = writeTranscript(sessionsDir, 'sess-b', 'projectB');
    const fileGlobal = writeTranscript(sessionsDir, 'sess-global', 'noProject');
    registerSession(store, 'sess-a', 'proj:projA', fileA);
    registerSession(store, 'sess-b', 'proj:projB', fileB);
    registerSession(store, 'sess-global', 'global', fileGlobal);

    const hits = await searchHits(svc, { projectId: 'projA' });
    expect(hits.map((hit) => hit.sessionId).sort()).toEqual(['sess-a', 'sess-global']);
    store.close();
  });

  it('Bot 会话只搜到该成员 / 该群的原文，看不到项目与別的群', async () => {
    const { userData, sessionsDir } = makeUserData();
    const svc = makeService(userData, sessionsDir);
    const store = svc.getStore();
    const fileBot = writeTranscript(sessionsDir, 'sess-bot', 'bot');
    const fileChat = writeTranscript(sessionsDir, 'sess-chat', 'chat');
    const fileProj = writeTranscript(sessionsDir, 'sess-proj', 'projectA');
    const fileOtherBot = writeTranscript(sessionsDir, 'sess-other-bot', 'otherBot');
    registerSession(store, 'sess-bot', `bot:${BOT_ID}`, fileBot);
    registerSession(store, 'sess-chat', `chat:${CHAT_ID}`, fileChat);
    registerSession(store, 'sess-proj', 'proj:projA', fileProj);
    registerSession(
      store,
      'sess-other-bot',
      'bot:b0000000-0000-4000-8000-000000000009',
      fileOtherBot
    );

    const hits = await searchHits(svc, { botId: BOT_ID, chatId: CHAT_ID });
    expect(hits.map((hit) => hit.sessionId).sort()).toEqual(['sess-bot', 'sess-chat']);
    store.close();
  });

  it('秘书能搜到自己私有空间与它可见项目的原文，看不到不可见项目', async () => {
    const { userData, sessionsDir } = makeUserData();
    const svc = makeService(userData, sessionsDir);
    const store = svc.getStore();
    const filePrivate = writeTranscript(sessionsDir, 'sess-private', 'secretary');
    const fileVisible = writeTranscript(sessionsDir, 'sess-visible', 'projectA');
    const fileHidden = writeTranscript(sessionsDir, 'sess-hidden', 'projectB');
    registerSession(store, 'sess-private', 'proj:secHome', filePrivate);
    registerSession(store, 'sess-visible', 'proj:projA', fileVisible);
    registerSession(store, 'sess-hidden', 'proj:projB', fileHidden);

    const hits = await searchHits(svc, {
      projectId: 'secHome',
      secretary: { projectIds: ['secHome', 'projA'], sessionId: 'sec-session' },
    });
    expect(hits.map((hit) => hit.sessionId).sort()).toEqual(['sess-private', 'sess-visible']);
    store.close();
  });

  it('没有登记过的会话、以及指向 sessions 目录之外的游标都搜不到（fail-closed）', async () => {
    const { userData, sessionsDir } = makeUserData();
    const svc = makeService(userData, sessionsDir);
    const store = svc.getStore();
    // 落盘了 .jsonl 但没有任何空间登记它（未蒸馏过的会话）
    writeTranscript(sessionsDir, 'sess-unregistered', 'projectA');
    const outside = path.join(userData, 'outside.jsonl');
    fs.writeFileSync(
      outside,
      JSON.stringify({
        type: 'message',
        id: 'e1',
        message: { role: 'user', content: `${QUERY}（目录之外）` },
      }),
      'utf8'
    );
    registerSession(store, 'sess-outside', 'proj:projA', outside);

    expect(await searchHits(svc, { projectId: 'projA' })).toEqual([]);
    store.close();
  });
});
