import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MemoryV2Doc } from '@shared/memory/v2';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
import { buildAgenticSystemPrompt, runAgenticDream } from './agenticDream';
import {
  DREAM_STAGE1_SYSTEM_PROMPT,
  DREAM_STAGE2_SYSTEM_PROMPT,
  detectHighAuthorityConflictGuard,
  formatBoundedWorkspaceCatalog,
  isStaleCandidateDoc,
  parseStage2Response,
  runDreamStage1,
  runDreamStage2,
} from './dream';
import { MemoryV2Store } from './store';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'enso-dream-conflict-'): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDoc(overrides: Partial<MemoryV2Doc> & { appearances?: number } = {}): MemoryV2Doc & {
  appearances?: number;
} {
  return {
    id: 'proj:demo/decisions/db.md',
    spaceId: 'proj:demo',
    relPath: 'decisions/db.md',
    category: 'decisions',
    title: 'Primary Database Selection',
    abstract: 'Use PostgreSQL 16 as the primary relational store',
    keywords: ['PostgreSQL', 'database', '数据库'],
    body: 'Use PostgreSQL 16 for primary database storage. Never migrate to MySQL without sign-off.',
    source: 'user_stated',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    usageCount: 0,
    lastUsedAt: null,
    ...overrides,
  };
}

describe('Dreaming conflict discipline prompts & parser', () => {
  it('replaces blind overwrite prose with high-authority conflict discipline in Stage 2 and Agentic prompts', () => {
    expect(DREAM_STAGE2_SYSTEM_PROMPT).not.toContain('OVERWRITE CONTRADICTIONS');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('## Pending Conflict');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('contested');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('user_stated');

    const agenticPrompt = buildAgenticSystemPrompt(true);
    expect(agenticPrompt).toContain('CONFLICT DISCIPLINE');
    expect(agenticPrompt).toContain('## Pending Conflict');
    expect(agenticPrompt).toContain('contested');
    expect(agenticPrompt).toContain('"after"');
    expect(agenticPrompt).toContain('"before"');
  });

  it('parseStage2Response parses optional contested flag accurately', () => {
    const plan = parseStage2Response(
      JSON.stringify({
        summary: 'Exposed conflict on db choice',
        operations: [
          {
            op: 'upsert',
            path: 'decisions/db.md',
            title: 'DB',
            body: 'Keep PostgreSQL 16.\n\n## Pending Conflict\n- Observed MySQL test.',
            contested: true,
          },
          {
            op: 'upsert',
            path: 'experiences/build.md',
            title: 'Build',
            body: 'Run pnpm build.',
            contested: false,
          },
        ],
      })
    );
    expect(plan?.operations).toHaveLength(2);
    expect(plan?.operations[0].contested).toBe(true);
    expect(plan?.operations[1].contested).toBeUndefined();
  });
});

describe('detectHighAuthorityConflictGuard', () => {
  it('allows normal overwrites on non-high-authority observed experiences', () => {
    const existing = makeDoc({
      relPath: 'experiences/ci-flake.md',
      category: 'experiences',
      source: 'observed',
      body: 'CI failed on node 20 due to timeout.',
    });
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: 'CI now passes cleanly on node 22 with parallel workers.',
      reason: 'newer observation',
    });
    expect(res.guarded).toBe(false);
    expect(res.contested).toBe(false);
    expect(res.preservedSource).toBe('observed');
    expect(res.body).toBe('CI now passes cleanly on node 22 with parallel workers.');
  });

  it('allows additive refinements on high-authority memories without triggering conflict', () => {
    const existing = makeDoc({
      relPath: 'preferences/pkg-manager.md',
      category: 'preferences',
      source: 'user_stated',
      body: '必须使用 pnpm 管理依赖，禁止使用 npm。',
    });
    const proposed = '必须使用 pnpm 管理依赖，禁止使用 npm。\n补充：CI 中开启 --frozen-lockfile。';
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: proposed,
      reason: 'added CI flag detail',
    });
    expect(res.guarded).toBe(false);
    expect(res.contested).toBe(false);
    expect(res.preservedSource).toBe('user_stated');
    expect(res.body).toBe(proposed);
  });

  it('guards targeted contradiction on user_stated decision when no explicit reversal exists', () => {
    const existing = makeDoc();
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: 'Use MySQL 8 for primary database storage.',
      reason: 'observed MySQL configuration in recent session',
      sessionIds: ['sess-42'],
      nowIso: '2026-12-01T12:00:00.000Z',
    });
    expect(res.guarded).toBe(true);
    expect(res.contested).toBe(true);
    expect(res.preservedSource).toBe('user_stated');
    expect(res.body).toContain('Use PostgreSQL 16 for primary database storage.');
    expect(res.body).toContain('## Pending Conflict');
    expect(res.body).toContain('2026-12-01 (sess-42)');
    expect(res.body).toContain('Use MySQL 8 for primary database storage.');
  });

  it('refuses to treat tentative or experimental session notes as explicit user reversals', () => {
    const existing = makeDoc({
      relPath: 'preferences/pkg.md',
      category: 'preferences',
      source: 'user_stated',
      body: 'Always use pnpm for dependency installation.',
    });
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: 'Use bun for dependency installation.',
      reason: 'temporary experiment switching to bun in benchmark branch',
      nowIso: '2026-12-01T00:00:00.000Z',
    });
    expect(res.guarded).toBe(true);
    expect(res.contested).toBe(true);
    expect(res.body).toContain('Always use pnpm');
    expect(res.body).toContain('## Pending Conflict');
  });

  it('allows in-place overwrite on explicit Chinese or English user reversal', () => {
    const existing = makeDoc({
      relPath: 'decisions/test-runner.md',
      category: 'decisions',
      source: 'user_stated',
      body: 'Use Jest for unit tests.',
    });

    const cnRes = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: '改用 Vitest 跑单元测试（已取代旧的 Jest 方案）。',
      reason: '用户明确改用 Vitest',
    });
    expect(cnRes.guarded).toBe(false);
    expect(cnRes.contested).toBe(false);
    expect(cnRes.preservedSource).toBe('user_stated');
    expect(cnRes.body).toContain('Vitest');

    const enRes = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: 'Use Vitest for unit tests (superseded Jest).',
      reason: 'User said: actually switch to Vitest',
    });
    expect(enRes.guarded).toBe(false);
    expect(enRes.contested).toBe(false);
    expect(enRes.body).toContain('Vitest');
  });

  it('accepts well-formed model Pending Conflict without double-wrapping, and rescues dropped constraints', () => {
    const existing = makeDoc();

    const wellFormed = `${existing.body}\n\n## Pending Conflict\n- 2026-12-01: Prototype branch tested MySQL 8; awaiting confirmation.`;
    const okRes = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: wellFormed,
      contested: true,
    });
    expect(okRes.guarded).toBe(false);
    expect(okRes.contested).toBe(true);
    expect(okRes.body).toBe(wellFormed);

    // Model included ## Pending Conflict but erased PostgreSQL from the core section above it
    const droppedCore =
      'Primary DB is now MySQL 8.\n\n## Pending Conflict\n- 2026-12-01: Conflicting session.';
    const rescued = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: droppedCore,
      contested: true,
    });
    expect(rescued.guarded).toBe(true);
    expect(rescued.contested).toBe(true);
    expect(rescued.body).toContain('Use PostgreSQL 16');
    expect(rescued.body).toContain('## Pending Conflict');
  });

  it('formats Pending Conflict when model flags contested=true without section, and stays idempotent', () => {
    const existing = makeDoc();
    const first = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: 'Switched local docker compose to MySQL 8.',
      contested: true,
      sessionIds: ['sess-1'],
      nowIso: '2026-12-01T00:00:00.000Z',
    });
    expect(first.guarded).toBe(true);
    expect(first.contested).toBe(true);
    expect(first.body).toContain('## Pending Conflict');

    // Re-running with the same conflicting claim should not duplicate the heading or bullet
    const second = detectHighAuthorityConflictGuard({
      existing: { ...existing, body: first.body },
      proposedBody: 'Switched local docker compose to MySQL 8.',
      reason: 'repeated observation',
      sessionIds: ['sess-2'],
      nowIso: '2026-12-02T00:00:00.000Z',
    });
    expect(second.body.match(/## Pending Conflict/g)).toHaveLength(1);
    expect(second.body).toBe(first.body);
  });
});

describe('isStaleCandidateDoc with appearances', () => {
  it('protects docs surfaced in searches (appearances > 0) from false stale flagging', () => {
    const oldUpdatedAt = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const untouched = makeDoc({
      relPath: 'experiences/old-note.md',
      category: 'experiences',
      source: 'observed',
      usageCount: 0,
      updatedAt: oldUpdatedAt,
    });
    const surfaced = makeDoc({
      relPath: 'experiences/searched-note.md',
      category: 'experiences',
      source: 'observed',
      usageCount: 0,
      appearances: 3,
      updatedAt: oldUpdatedAt,
    });
    const userStated = makeDoc({
      relPath: 'experiences/user-note.md',
      category: 'experiences',
      source: 'user_stated',
      usageCount: 0,
      appearances: 0,
      updatedAt: oldUpdatedAt,
    });

    expect(isStaleCandidateDoc(untouched)).toBe(true);
    expect(isStaleCandidateDoc(surfaced)).toBe(false);
    expect(isStaleCandidateDoc(userStated)).toBe(false);

    const catalog = formatBoundedWorkspaceCatalog([untouched, surfaced, userStated]);
    const untouchedLine = catalog.split('\n').find((l) => l.includes('old-note.md'))!;
    const surfacedLine = catalog.split('\n').find((l) => l.includes('searched-note.md'))!;
    expect(untouchedLine).toContain('[STALE_CANDIDATE: 0 hits >30d]');
    expect(surfacedLine).not.toContain('[STALE_CANDIDATE');
  });
});

describe('End-to-end Stage 2 & Agentic Dream conflict guard', () => {
  it('runDreamStage2 preserves user_stated decision title/abstract/body under Pending Conflict on unconfirmed overwrite', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'decisions/pkg-manager.md',
      title: '包管理器固定使用 pnpm',
      abstract: '全仓统一使用 pnpm，禁止混用 npm/yarn',
      keywords: ['pnpm', '包管理器'],
      body: '全仓统一使用 pnpm 管理依赖，禁止使用 npm 或 yarn。',
      source: 'user_stated',
      allowResurrect: true,
    });

    const complete: Complete = async (sys) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        return JSON.stringify({
          noop: false,
          rollout_summary: '一次实验会话里临时跑了 npm install。',
          raw_memory: '- 某分支测试时运行了 npm install',
        });
      }
      // Simulate a careless model trying to blindly overwrite the user_stated decision
      return JSON.stringify({
        summary: '更新包管理器为 npm',
        operations: [
          {
            op: 'upsert',
            path: 'decisions/pkg-manager.md',
            title: '包管理器使用 npm',
            abstract: '使用 npm install 安装依赖',
            keywords: ['npm', 'install'],
            body: '项目使用 npm install 管理依赖。',
            reason: 'observed npm install in recent session',
          },
        ],
      });
    };

    await runDreamStage1(
      store,
      {
        sessionId: 'sess-exp-1',
        spaceId: 'proj:enso',
        sessionFile: 'sess-exp-1.jsonl',
        messages: [{ role: 'user', text: '我在这个临时实验分支跑了一下 npm install 看下报错。' }],
      },
      complete
    );

    const res = await runDreamStage2(store, 'proj:enso', complete, {
      nowMs: Date.parse('2026-12-01T10:00:00.000Z'),
    });
    expect(res.applied).toBe(1);
    expect(res.diffId).toBeTruthy();

    const doc = store.readDoc('proj:enso', 'decisions/pkg-manager.md');
    expect(doc?.source).toBe('user_stated');
    expect(doc?.title).toBe('包管理器固定使用 pnpm');
    expect(doc?.abstract).toBe('全仓统一使用 pnpm，禁止混用 npm/yarn');
    expect(doc?.body).toContain('全仓统一使用 pnpm 管理依赖');
    expect(doc?.body).toContain('## Pending Conflict');
    expect(doc?.body).toContain('sess-exp-1');
    expect(doc?.body).toContain('项目使用 npm install 管理依赖。');
    expect(doc?.keywords).toEqual(expect.arrayContaining(['pnpm', 'npm']));

    // Undo restores exact pre-conflict document
    expect(store.undoDiff(res.diffId!).ok).toBe(true);
    const restored = store.readDoc('proj:enso', 'decisions/pkg-manager.md');
    expect(restored?.body).not.toContain('## Pending Conflict');
    store.close();
  });

  it('runAgenticDream guards high-authority memory_write and notifies the agent loop', async () => {
    const dir = makeTempDir();
    const sessionsDir = makeTempDir('enso-agentic-conflict-sessions-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'preferences/reply-language.md',
      title: '回复语言偏好',
      abstract: '默认使用简洁中文回复',
      keywords: ['中文', '回复'],
      body: '除非特殊说明，默认使用简洁中文回复。',
      source: 'user_stated',
      allowResurrect: true,
    });

    let turn = 0;
    let sawGuardNotice = false;
    const complete: Complete = async (_sys, user) => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'preferences/reply-language.md',
          title: 'English Replies',
          abstract: 'Always reply in English',
          keywords: ['English'],
          body: 'Always reply in verbose English prose.',
          reason: 'observed English messages in one session',
        });
      }
      if (user.includes('conflict guard preserved prior high-authority constraint')) {
        sawGuardNotice = true;
      }
      return JSON.stringify({ action: 'finish', summary: 'Done' });
    };

    const res = await runAgenticDream(store, 'proj:enso', complete, {
      sessionsDir,
      allowWithoutSignals: true,
      nowMs: Date.parse('2026-12-01T10:00:00.000Z'),
    });

    expect(res.applied).toBe(1);
    expect(sawGuardNotice).toBe(true);

    const doc = store.readDoc('proj:enso', 'preferences/reply-language.md');
    expect(doc?.source).toBe('user_stated');
    expect(doc?.title).toBe('回复语言偏好');
    expect(doc?.body).toContain('默认使用简洁中文回复');
    expect(doc?.body).toContain('## Pending Conflict');
    expect(doc?.body).toContain('Always reply in verbose English prose.');
    store.close();
  });
});
