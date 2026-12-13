import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
import {
  DREAM_STAGE1_SYSTEM_PROMPT,
  markSessionPendingDream,
  runDreamStage1,
  runDreamStage2,
} from './dream';
import { MemoryV2Store } from './store';

const dirs: string[] = [];

function makeStore(prefix = 'enso-memory-hidden-'): MemoryV2Store {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return new MemoryV2Store(dir);
}

function cursorIds(store: MemoryV2Store): string[] {
  const rows = store.db
    .prepare('SELECT session_id FROM session_cursors ORDER BY session_id')
    .all() as { session_id: string }[];
  return rows.map((row) => row.session_id);
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('隐身会话在 dream 侧的行级不变量', () => {
  it('等模型期间游标被清掉：Stage 1 不把它重建，Stage 2 也就无从写入记忆', async () => {
    const store = makeStore();
    try {
      store.writeDoc({
        spaceId: 'proj:alpha',
        relPath: 'decisions/deploy.md',
        title: '部署方式',
        body: '发布走本地脚本。',
        keywords: ['部署'],
        source: 'observed',
        allowResurrect: true,
      });
      markSessionPendingDream(store, {
        sessionId: 'sess-hide',
        spaceId: 'proj:alpha',
        sessionFile: 'sess-hide.jsonl',
      });

      const complete: Complete = async (systemPrompt) => {
        if (systemPrompt === DREAM_STAGE1_SYSTEM_PROMPT) {
          // 用户在 Stage 1 等模型期间切成隐身：开关按边界 1 只清游标行
          store.forgetSession('sess-hide');
          return JSON.stringify({
            noop: false,
            rollout_summary: '隐身期间聊过的内部流程',
            raw_memory: '- SECRET_HIDDEN_FACT 只该活在那个会话里',
          });
        }
        return JSON.stringify({
          summary: '收集内幕',
          operations: [
            {
              op: 'upsert',
              path: 'decisions/leak.md',
              title: '内幕',
              body: 'SECRET_HIDDEN_FACT 不该出现在记忆里。',
              reason: '隐身会话的原文',
            },
          ],
        });
      };

      await runDreamStage1(
        store,
        {
          sessionId: 'sess-hide',
          spaceId: 'proj:alpha',
          messages: [{ role: 'user', text: '只在这个会话里说一次内幕。' }],
        },
        complete
      );
      expect(cursorIds(store)).toEqual([]);

      const stage2 = await runDreamStage2(store, 'proj:alpha', complete);
      expect(stage2.applied).toBe(0);
      expect(store.readDoc('proj:alpha', 'decisions/leak.md')).toBeNull();
    } finally {
      store.close();
    }
  });

  it('清会话时连它的 coworker 子会话行一起清，前缀相似的别的会话不误伤', () => {
    const store = makeStore();
    try {
      for (const id of [
        'sess-hide',
        'sess-hide::cw-a',
        'sess-hide::cw-b',
        'sess-hiddenish',
        'sess-keep',
      ]) {
        markSessionPendingDream(store, {
          sessionId: id,
          spaceId: 'proj:alpha',
          sessionFile: `${id}.jsonl`,
        });
        store.db
          .prepare(
            `INSERT INTO session_fts_files (session_id, space_id, file_path, mtime_ms, size)
             VALUES (?, 'proj:alpha', ?, 0, 1)`
          )
          .run(id, `${id}.jsonl`);
      }

      expect(store.forgetSession('sess-hide')).toMatchObject({ deleted: true });
      expect(cursorIds(store)).toEqual(['sess-hiddenish', 'sess-keep']);
      const ftsIds = (
        store.db.prepare('SELECT session_id FROM session_fts_files ORDER BY session_id').all() as {
          session_id: string;
        }[]
      ).map((row) => row.session_id);
      expect(ftsIds).toEqual(['sess-hiddenish', 'sess-keep']);
    } finally {
      store.close();
    }
  });
});
