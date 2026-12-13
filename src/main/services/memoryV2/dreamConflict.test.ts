import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MemoryV2Doc } from '@shared/memory/v2';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
import { buildAgenticSystemPrompt, runAgenticDream } from './agenticDream';
import {
  appendPendingConflictEntry,
  collectWikiLinkTargets,
  DREAM_STAGE1_SYSTEM_PROMPT,
  DREAM_STAGE2_SYSTEM_PROMPT,
  detectHighAuthorityConflictGuard,
  formatBoundedWorkspaceCatalog,
  isLowValueOrBloatingUpsert,
  isSinglePrLogMemoryPath,
  isStaleCandidateDoc,
  markSessionPendingDream,
  parseStage2Response,
  runDreamCycle,
  runDreamStage1,
  runDreamStage2,
  shouldBlockHighAuthorityDelete,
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

  it('retains intent words (fix/error/规则/偏好) in core-content drop checks on short high-authority docs', () => {
    const enShort = makeDoc({
      relPath: 'preferences/lint-rule.md',
      category: 'preferences',
      source: 'user_stated',
      body: 'Always fix lint error rule before push.',
    });
    const enDropped = detectHighAuthorityConflictGuard({
      existing: enShort,
      proposedBody: 'Always run lint check before push.',
      reason: 'observed relaxed workflow',
      nowIso: '2026-12-01T00:00:00.000Z',
    });
    expect(enDropped.guarded).toBe(true);
    expect(enDropped.body).toContain('Always fix lint error rule before push.');
    expect(enDropped.body).toContain('## Pending Conflict');

    const cnShort = makeDoc({
      relPath: 'preferences/reply-rule.md',
      category: 'preferences',
      source: 'user_stated',
      body: '严格遵守简洁中文回复偏好与提交规则。',
    });
    const cnDropped = detectHighAuthorityConflictGuard({
      existing: cnShort,
      proposedBody: '可以使用简洁中文与英文混合输出。',
      reason: 'observed bilingual session',
      nowIso: '2026-12-01T00:00:00.000Z',
    });
    expect(cnDropped.guarded).toBe(true);
    expect(cnDropped.body).toContain('严格遵守简洁中文回复偏好与提交规则。');
    expect(cnDropped.body).toContain('## Pending Conflict');
  });

  it('blocks deleting or rewording one rule in a short Chinese-only high-authority doc', () => {
    const threeRules = '- 回复一律使用中文。\n- 提交前先跑类型检查。\n- 汇报要写根因和提交号。';
    const attacks: Array<{ body: string; proposedBody: string; kept: string }> = [
      {
        body: `${threeRules}\n- 不新增入口。`,
        proposedBody: threeRules,
        kept: '- 不新增入口。',
      },
      {
        body: threeRules,
        proposedBody: '- 回复一律使用英文。\n- 提交前先跑类型检查。\n- 汇报要写根因和提交号。',
        kept: '- 回复一律使用中文。',
      },
      {
        body: threeRules,
        proposedBody: '- 回复一律使用中文。\n- 提交前跳过类型检查。\n- 汇报要写根因和提交号。',
        kept: '- 提交前先跑类型检查。',
      },
    ];
    for (const source of ['user_stated', 'observed'] as const) {
      for (const { body, proposedBody, kept } of attacks) {
        const res = detectHighAuthorityConflictGuard({
          existing: makeDoc({
            relPath: 'preferences/workflow.md',
            category: 'preferences',
            source,
            body,
          }),
          proposedBody,
          reason: '整理合并',
          nowIso: '2026-12-10T00:00:00.000Z',
        });
        expect(res.guarded).toBe(true);
        expect(res.contested).toBe(true);
        expect(res.body).toContain(kept);
        expect(res.body).toContain('## Pending Conflict');
      }
    }
  });

  it('still allows reordering, inserting words, dedup and merging in short Chinese-only docs', () => {
    const body = '- 回复一律使用中文。\n- 提交前先跑类型检查。\n- 汇报要写根因和提交号。';
    const rewrites = [
      '- 所有回复一律使用中文。\n- 每次提交前先跑类型检查。\n- 汇报要写根因和提交号。',
      '- 汇报要写提交号和根因。\n- 提交前先跑类型检查。\n- 回复一律使用中文。',
      '回复一律使用中文；提交前先跑类型检查；汇报要写根因和提交号。',
      `${body}\n- 回复一律使用中文。`,
      `${body}\n- 合并自 workflow-old：提交前先跑 lint。`,
    ];
    for (const source of ['user_stated', 'observed'] as const) {
      for (const proposedBody of rewrites) {
        const res = detectHighAuthorityConflictGuard({
          existing: makeDoc({
            relPath: 'preferences/workflow.md',
            category: 'preferences',
            source,
            body,
          }),
          proposedBody,
          reason: '合并去重',
        });
        expect(res.guarded).toBe(false);
        expect(res.body).toBe(proposedBody);
      }
    }
  });

  it('keeps the Pending Conflict section when Dream drops only that section', () => {
    const core = '- 回复一律使用中文。';
    const conflict =
      '## Pending Conflict\n- [2026-12-01 (sess-9)] Unconfirmed conflicting claim: 回复使用英文';
    for (const source of ['user_stated', 'observed'] as const) {
      const existing = makeDoc({
        relPath: 'preferences/lang.md',
        category: 'preferences',
        source,
        body: `${core}\n\n${conflict}`,
      });
      const res = detectHighAuthorityConflictGuard({
        existing,
        proposedBody: core,
        reason: '清理冲突',
      });
      expect(res.contested).toBe(true);
      expect(res.body).toContain(core);
      expect(res.body).toContain(conflict);

      const resolved = detectHighAuthorityConflictGuard({
        existing,
        proposedBody: '- 回复一律使用英文。',
        reason: '用户明确改用英文回复',
      });
      expect(resolved.guarded).toBe(false);
      expect(resolved.contested).toBe(false);
      expect(resolved.body).toBe('- 回复一律使用英文。');
    }
  });

  it('keeps every prior Pending Conflict entry when Dream writes its own conflict section', () => {
    const core = '- 回复一律使用中文。';
    const oldEntries = [
      '- [2026-12-01 (sess-9)] Unconfirmed conflicting claim: 回复使用英文',
      '- [2026-12-03 (sess-12)] Unconfirmed conflicting claim: 中英混合回复',
    ];
    const newEntry = '- 2026-12-10: 某次会话要求日文回复，待确认。';
    for (const source of ['user_stated', 'observed'] as const) {
      const existing = makeDoc({
        relPath: 'preferences/lang.md',
        category: 'preferences',
        source,
        body: `${core}\n\n## Pending Conflict\n${oldEntries.join('\n')}`,
      });
      for (const proposedCore of [core, '- 回复一律使用日文。']) {
        const res = detectHighAuthorityConflictGuard({
          existing,
          proposedBody: `${proposedCore}\n\n## Pending Conflict\n${newEntry}`,
          contested: true,
          reason: '整理冲突',
        });
        expect(res.contested).toBe(true);
        expect(res.body).toContain(core);
        expect(res.body.match(/## Pending Conflict/g)).toHaveLength(1);
        for (const entry of [...oldEntries, newEntry]) expect(res.body).toContain(entry);
      }

      const keepsAll = `${core}\n\n## Pending Conflict\n${[...oldEntries, newEntry].join('\n')}`;
      const passthrough = detectHighAuthorityConflictGuard({
        existing,
        proposedBody: keepsAll,
        contested: true,
      });
      expect(passthrough.guarded).toBe(false);
      expect(passthrough.body).toBe(keepsAll);
    }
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

    markSessionPendingDream(store, {
      sessionId: 'sess-exp-1',
      spaceId: 'proj:enso',
      sessionFile: 'sess-exp-1.jsonl',
    });
    await runDreamStage1(
      store,
      {
        sessionId: 'sess-exp-1',
        spaceId: 'proj:enso',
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

describe('shouldBlockHighAuthorityDelete & end-to-end delete protection', () => {
  it('blocks automated prune of user_stated docs unless explicit user forget is present', () => {
    const userDoc = makeDoc({
      relPath: 'preferences/no-force-push.md',
      category: 'preferences',
      source: 'user_stated',
    });
    const observedDoc = makeDoc({
      relPath: 'experiences/old-ci.md',
      category: 'experiences',
      source: 'observed',
    });

    // Routine/stale pruning of user_stated is blocked
    expect(shouldBlockHighAuthorityDelete(userDoc, 'routine prune', 'Prune old notes')).toBe(true);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'stale 0-hit noise', '')).toBe(true);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'deep_dream_prune')).toBe(true);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'cleanup', '记录下来防止遗忘关键步骤')).toBe(
      true
    );

    // Explicit user forget requests (EN & CN) in reason or signals allow deletion
    expect(shouldBlockHighAuthorityDelete(userDoc, 'user requested forget', '')).toBe(false);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'explicit forget', '')).toBe(false);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'cleanup', 'User said: forget this rule')).toBe(
      false
    );
    expect(shouldBlockHighAuthorityDelete(userDoc, '用户要求忘记', '')).toBe(false);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'prune', '用户明确说请忘记这条配置')).toBe(
      false
    );
    expect(shouldBlockHighAuthorityDelete(userDoc, '遗忘', '')).toBe(false);

    // Observed docs (and null/undefined) are never blocked by user_stated delete guard
    expect(shouldBlockHighAuthorityDelete(observedDoc, 'routine prune', 'Prune old notes')).toBe(
      false
    );
    expect(shouldBlockHighAuthorityDelete(null, 'routine prune')).toBe(false);
    expect(shouldBlockHighAuthorityDelete(undefined, 'routine prune')).toBe(false);
  });

  it('runDreamStage2 blocks routine prune of user_stated while still pruning observed stale docs', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'global',
      relPath: 'preferences/no-force-push.md',
      title: '禁止强制推送共享分支',
      abstract: '禁止对 main 执行 git push --force',
      keywords: ['git', 'force-push', 'main'],
      body: '任何时候严禁对 main 分支执行 git push --force。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'global',
      relPath: 'experiences/stale-temp.md',
      title: 'Old One-Off Debug Note',
      abstract: 'Temporary debugging note',
      keywords: ['debug', 'temp'],
      body: 'Temporary debug flag used once.',
      source: 'observed',
      allowResurrect: true,
    });

    markSessionPendingDream(store, {
      sessionId: 'sess-prune-1',
      spaceId: 'global',
      sessionFile: 'sess-prune-1.jsonl',
      lastEntryId: 'e1',
    });
    store.db
      .prepare(
        "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = 'Cleanup pass', raw_memory = 'Prune old notes', consumed_in_s2 = 0 WHERE session_id = 'sess-prune-1'"
      )
      .run();

    const res = await runDreamStage2(
      store,
      'global',
      async () =>
        JSON.stringify({
          summary: 'Prune stale notes',
          operations: [
            { op: 'delete', path: 'preferences/no-force-push.md', reason: 'routine prune' },
            { op: 'delete', path: 'experiences/stale-temp.md', reason: 'stale 0-hit noise' },
          ],
        }),
      { nowMs: Date.parse('2026-12-01T10:00:00.000Z') }
    );

    expect(res.applied).toBe(1);
    expect(res.summary).toContain('protected user_stated delete: preferences/no-force-push.md');

    const kept = store.readDoc('global', 'preferences/no-force-push.md');
    expect(kept).not.toBeNull();
    expect(kept?.source).toBe('user_stated');
    expect(kept?.body).toContain('git push --force');

    expect(store.readDoc('global', 'experiences/stale-temp.md')).toBeNull();
    store.close();
  });

  it('runDreamStage2 allows deleting user_stated doc when explicit user forget signal exists', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'global',
      relPath: 'preferences/proxy-port.md',
      title: '本地代理端口',
      abstract: '旧的本地代理端口 7890',
      keywords: ['proxy', '7890'],
      body: '默认使用 7890 端口。',
      source: 'user_stated',
      allowResurrect: true,
    });

    markSessionPendingDream(store, {
      sessionId: 'sess-forget-1',
      spaceId: 'global',
      sessionFile: 'sess-forget-1.jsonl',
      lastEntryId: 'e1',
    });
    store.db
      .prepare(
        "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = '用户要求忘记旧代理端口', raw_memory = '请忘记 7890 代理端口偏好', consumed_in_s2 = 0 WHERE session_id = 'sess-forget-1'"
      )
      .run();

    const res = await runDreamStage2(
      store,
      'global',
      async () =>
        JSON.stringify({
          summary: 'Deleted forgotten preference',
          operations: [
            {
              op: 'delete',
              path: 'preferences/proxy-port.md',
              reason: 'user requested forget',
            },
          ],
        }),
      { nowMs: Date.parse('2026-12-01T10:00:00.000Z') }
    );

    expect(res.applied).toBe(1);
    expect(res.summary).not.toContain('protected user_stated delete');
    expect(store.readDoc('global', 'preferences/proxy-port.md')).toBeNull();
    store.close();
  });

  it('runAgenticDream blocks routine memory_delete of user_stated and allows explicit forget & observed prune', async () => {
    const dir = makeTempDir();
    const sessionsDir = makeTempDir('enso-agentic-delete-sessions-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'preferences/no-force-push.md',
      title: '禁止强制推送',
      abstract: '严禁 force push',
      keywords: ['git', 'force-push'],
      body: '严禁对 main 分支执行 force push。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'preferences/old-proxy.md',
      title: '旧代理设置',
      abstract: '旧代理端口',
      keywords: ['proxy'],
      body: '代理端口 1080。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'experiences/stale-note.md',
      title: '过期日志',
      abstract: '临时观察',
      keywords: ['stale'],
      body: '过期临时观察。',
      source: 'observed',
      allowResurrect: true,
    });

    let turn = 0;
    let sawDeleteBlockNotice = false;
    const complete: Complete = async (_sys, user) => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({
          actions: [
            {
              action: 'memory_delete',
              path: 'preferences/no-force-push.md',
              reason: 'routine prune',
            },
            {
              action: 'memory_delete',
              path: 'preferences/old-proxy.md',
              reason: 'user requested forget',
            },
            {
              action: 'memory_delete',
              path: 'experiences/stale-note.md',
              reason: 'stale 0-hit noise',
            },
          ],
        });
      }
      if (user.includes('Blocked: cannot delete user_stated memory')) {
        sawDeleteBlockNotice = true;
      }
      return JSON.stringify({ action: 'finish', summary: 'Cleanup done' });
    };

    const res = await runAgenticDream(store, 'proj:enso', complete, {
      sessionsDir,
      allowWithoutSignals: true,
      nowMs: Date.parse('2026-12-01T10:00:00.000Z'),
    });

    expect(sawDeleteBlockNotice).toBe(true);
    expect(res.applied).toBe(2);
    expect(store.readDoc('proj:enso', 'preferences/no-force-push.md')?.source).toBe('user_stated');
    expect(store.readDoc('proj:enso', 'preferences/old-proxy.md')).toBeNull();
    expect(store.readDoc('proj:enso', 'experiences/stale-note.md')).toBeNull();
    store.close();
  });
});

describe('review #811 regressions', () => {
  it('does not treat unrelated delete/remove requests in session signals as a memory forget request', () => {
    const userDoc = makeDoc();
    expect(
      shouldBlockHighAuthorityDelete(
        userDoc,
        'stale 0-hit noise',
        'User asked to remove the unused lodash import. Please delete the tmp/ folder after the build.'
      )
    ).toBe(true);
    expect(
      shouldBlockHighAuthorityDelete(
        userDoc,
        'routine prune',
        "Don't forget about the release checklist before tagging."
      )
    ).toBe(true);
    expect(
      shouldBlockHighAuthorityDelete(userDoc, 'routine prune', '用户要求删除旧的测试文件')
    ).toBe(true);
    expect(
      shouldBlockHighAuthorityDelete(userDoc, 'routine prune', 'User asked to forget this rule')
    ).toBe(false);
    expect(shouldBlockHighAuthorityDelete(userDoc, 'routine prune', '用户要求删除这条记忆')).toBe(
      false
    );
  });

  it('runDreamStage2 reading full bodies does not count as search appearances for stale pruning', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    const writtenAt = new Date('2026-01-01T00:00:00.000Z');
    for (let i = 0; i < 14; i++) {
      store.writeDoc({
        spaceId: 'global',
        relPath: `experiences/kafka-note-${i}.md`,
        title: `Kafka consumer lag note ${i}`,
        abstract: `Kafka consumer lag observation ${i}`,
        keywords: ['kafka', 'consumer', 'lag'],
        body: `Kafka consumer lag spiked during rebalance ${i}.`,
        source: 'observed',
        now: writtenAt,
      });
    }
    markSessionPendingDream(store, {
      sessionId: 'sess-kafka-1',
      spaceId: 'global',
      sessionFile: 'sess-kafka-1.jsonl',
      lastEntryId: 'e1',
    });
    store.db
      .prepare(
        "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = 'Kafka consumer lag during rebalance', raw_memory = 'kafka consumer lag', consumed_in_s2 = 0 WHERE session_id = 'sess-kafka-1'"
      )
      .run();

    const nowMs = Date.parse('2026-12-01T10:00:00.000Z');
    await runDreamStage2(
      store,
      'global',
      async () => JSON.stringify({ summary: 'Nothing to change', operations: [] }),
      { nowMs }
    );

    store.flushPendingAppearances();
    for (const doc of store.listDocs('global')) {
      expect(doc.appearances ?? 0).toBe(0);
      expect(isStaleCandidateDoc(doc, nowMs)).toBe(true);
    }
    store.close();
  });

  it('WMem 记忆损伤护栏：即使词保留率 >= 95%，静默删掉反引号硬锚点或适用条件也必须触发保护', () => {
    const baseDoc = {
      id: 'proj:enso/decisions/release.md',
      spaceId: 'proj:enso',
      relPath: 'decisions/release.md',
      category: 'decisions' as const,
      title: '发布校验约定',
      abstract: '发布构建与签名约束',
      keywords: ['release', 'codesign', 'notarytool'],
      body: '每次发版前先运行完整构建、静态类型检查、代码规范检查与打包脚本，安装依赖时固定使用 `--frozen-lockfile` 保持锁文件一致，同时参考 [[release/notarization.md]]，仅在本地调试阶段可跳过签名步骤。',
      source: 'user_stated' as const,
      contentHash: 'h1',
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-01T00:00:00Z',
      usageCount: 3,
      lastUsedAt: '2026-11-10T00:00:00Z',
    };

    const droppedFlag = detectHighAuthorityConflictGuard({
      existing: baseDoc,
      proposedBody:
        '每次发版前先运行完整构建、静态类型检查、代码规范检查与打包脚本，安装依赖时保持锁文件一致，同时参考 [[release/notarization.md]]，仅在本地调试阶段可跳过签名步骤。',
      reason: '精简文案',
      signalContext: '普通构建讨论',
      sessionIds: ['s-anchor'],
      nowIso: '2026-12-03T00:00:00Z',
    });
    expect(droppedFlag.guarded).toBe(true);
    expect(droppedFlag.body).toContain('`--frozen-lockfile`');
    expect(droppedFlag.body).toContain('## Pending Conflict');

    const droppedCondition = detectHighAuthorityConflictGuard({
      existing: baseDoc,
      proposedBody:
        '每次发版前先运行完整构建、静态类型检查、代码规范检查与打包脚本，安装依赖时固定使用 `--frozen-lockfile` 保持锁文件一致，同时参考 [[release/notarization.md]]，在本地调试阶段可跳过签名步骤。',
      reason: '整理笔记',
      signalContext: '普通构建讨论',
      sessionIds: ['s-cond'],
      nowIso: '2026-12-03T00:00:00Z',
    });
    expect(droppedCondition.guarded).toBe(true);
    expect(droppedCondition.guardReason).toContain('contextual_condition');
    expect(droppedCondition.body).toContain('仅在本地调试阶段');
  });
});

describe('review #876 dated-log fold', () => {
  const RULE = '合并前必须跑 `pnpm test:changed`，严禁 force push。';

  function seedDatedLog(store: MemoryV2Store, spaceId: string) {
    store.writeDoc({
      spaceId,
      relPath: 'preferences/pr-workflow.md',
      title: 'PR 流程',
      abstract: 'PR 合并流程',
      keywords: ['pr', 'workflow'],
      body: 'PR 默认非草稿。',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId,
      relPath: 'preferences/2026-11-30-pr-batch.md',
      title: '11-30 流水账',
      abstract: '当日 PR 规则',
      keywords: ['pr'],
      body: RULE,
      source: 'user_stated',
      allowResurrect: true,
    });
  }

  function expectLosslessFoldAndUndo(store: MemoryV2Store, spaceId: string, diffId: string | null) {
    const folded = store.readDoc(spaceId, 'preferences/2026-11-30-pr-batch.md');
    expect(folded?.status).toBe('deprecated');
    expect(folded?.supersededBy).toBe('preferences/pr-workflow.md');
    expect(folded?.source).toBe('user_stated');
    expect(folded?.body).toContain(RULE);

    expect(diffId).not.toBeNull();
    expect(store.undoDiff(diffId!).ok).toBe(true);
    const restored = store.readDoc(spaceId, 'preferences/2026-11-30-pr-batch.md');
    expect(restored?.status ?? 'active').toBe('active');
    expect(restored?.supersededBy).toBeUndefined();
    expect(restored?.body).toContain(RULE);
  }

  it('runDreamStage2 deprecates a user_stated dated log without replacing its body', async () => {
    const store = new MemoryV2Store(makeTempDir());
    seedDatedLog(store, 'global');
    markSessionPendingDream(store, {
      sessionId: 'sess-fold-1',
      spaceId: 'global',
      sessionFile: 'sess-fold-1.jsonl',
      lastEntryId: 'e1',
    });
    store.db
      .prepare(
        "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = 'Routine', raw_memory = 'Routine work', consumed_in_s2 = 0 WHERE session_id = 'sess-fold-1'"
      )
      .run();

    const res = await runDreamStage2(
      store,
      'global',
      async () =>
        JSON.stringify({
          summary: 'Fold dated log',
          operations: [
            {
              op: 'upsert',
              path: 'preferences/2026-11-30-pr-batch.md',
              title: '11-30 流水账',
              abstract: '已归并',
              keywords: ['pr'],
              body: '已归并至 [[preferences/pr-workflow.md]]。',
              status: 'deprecated',
              supersededBy: 'preferences/pr-workflow.md',
              reason: 'fold legacy dated log',
            },
          ],
        }),
      { nowMs: Date.parse('2026-12-01T10:00:00.000Z') }
    );

    expectLosslessFoldAndUndo(store, 'global', res.diffId);
    store.close();
  });

  it('runAgenticDream deprecates a user_stated dated log without replacing its body', async () => {
    const store = new MemoryV2Store(makeTempDir());
    seedDatedLog(store, 'proj:enso');
    let turn = 0;
    const complete: Complete = async () => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'preferences/2026-11-30-pr-batch.md',
          title: '11-30 流水账',
          body: '已归并至 [[preferences/pr-workflow.md]]。',
          status: 'deprecated',
          supersededBy: 'preferences/pr-workflow.md',
          reason: 'fold legacy dated log',
        });
      }
      return JSON.stringify({ action: 'finish', summary: 'Folded' });
    };

    const res = await runAgenticDream(store, 'proj:enso', complete, {
      sessionsDir: makeTempDir('enso-fold-sessions-'),
      allowWithoutSignals: true,
      nowMs: Date.parse('2026-12-01T10:00:00.000Z'),
    });

    expectLosslessFoldAndUndo(store, 'proj:enso', res.diffId);
    store.close();
  });
});

describe('conflict-guard slimming, broken-link, anti-journal gates & all-noop last_dream_at', () => {
  it('allows removing broken [[wiki]] links when no memory resolves them, while still guarding valid links', () => {
    const existing = makeDoc({
      relPath: 'decisions/release.md',
      category: 'decisions',
      source: 'user_stated',
      body: '发版前必须运行 `pnpm build`，参考 [[release/notarization.md]] 与 [[experiences/missing-old.md]]。',
    });
    const linkTargets = collectWikiLinkTargets([
      { relPath: 'decisions/release.md' },
      { relPath: 'release/notarization.md' },
    ]);

    const removeBroken = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: '发版前必须运行 `pnpm build`，参考 [[release/notarization.md]]。',
      reason: '修复断链',
      linkTargets,
    });
    expect(removeBroken.guarded).toBe(false);
    expect(removeBroken.contested).toBe(false);
    expect(removeBroken.body).not.toContain('missing-old.md');

    const removeValid = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: '发版前必须运行 `pnpm build`，参考 [[experiences/missing-old.md]]。',
      reason: '精简文案',
      linkTargets,
      nowIso: '2026-12-05T00:00:00.000Z',
    });
    expect(removeValid.guarded).toBe(true);
    expect(removeValid.body).toContain('## Pending Conflict');
  });

  it('allows slimming an oversized (>1500c) observed high-authority doc without triggering conflict-guarded, unless condition guards are lost', () => {
    const repeatedNoise =
      '历史 PR 流水记录：某次提交调整了若干样式与临时测试脚本，无长期约束。'.repeat(55);
    const oversizedDoc = makeDoc({
      relPath: 'decisions/workflow.md',
      category: 'decisions',
      source: 'observed',
      body: `核心规则：提交前必须运行 \`pnpm test:changed\`，严禁对 main 分支执行 force push。\n\n${repeatedNoise}`,
    });
    expect(oversizedDoc.body.length).toBeGreaterThan(1500);

    const slimmedBody =
      '核心规则：提交前必须运行 `pnpm test:changed`，严禁对 main 分支执行 force push。所有变更保持最小范围，不附带无关重构，合并前确认类型检查、Lint 与单测全绿，相关跨层改动须同步更新协议、校验边界与回归测试。';
    expect(slimmedBody.length).toBeGreaterThanOrEqual(120);

    const allowed = detectHighAuthorityConflictGuard({
      existing: oversizedDoc,
      proposedBody: slimmedBody,
      reason: '瘦身压缩超长主题并去重历史流水账',
    });
    expect(allowed.guarded).toBe(false);
    expect(allowed.contested).toBe(false);
    expect(allowed.body).toBe(slimmedBody);

    // Stripping all negation/condition guards must still be blocked
    const droppedGuardsBody =
      '核心规则：提交前可以运行 `pnpm test:changed`，日常协作对 main 分支保持同步即可。所有变更保持最小范围，合并前查看类型检查与 Lint 状态，记录清晰的变更描述并补充对应测试用例，随后在评审通过后完成合并并通知团队成员。';
    expect(droppedGuardsBody.length).toBeGreaterThanOrEqual(120);
    const blocked = detectHighAuthorityConflictGuard({
      existing: oversizedDoc,
      proposedBody: droppedGuardsBody,
      reason: '瘦身压缩超长主题',
      nowIso: '2026-12-05T00:00:00.000Z',
    });
    expect(blocked.guarded).toBe(true);
    expect(blocked.body).toContain('## Pending Conflict');
  });

  it('appendPendingConflictEntry caps Pending Conflict bullets at the 3 most recent entries', () => {
    let body = 'Primary rule: always use pnpm.';
    for (let i = 1; i <= 5; i++) {
      body = appendPendingConflictEntry(body, `Conflicting claim #${i} using tool-${i}`, {
        dateTag: `2026-12-0${i}`,
        sessionIds: [`sess-${i}`],
        reason: `observation ${i}`,
      });
    }
    const bullets = body.split('\n').filter((l) => l.trim().startsWith('- ['));
    expect(bullets).toHaveLength(3);
    expect(body).not.toContain('Conflicting claim #1');
    expect(body).not.toContain('Conflicting claim #2');
    expect(body).toContain('Conflicting claim #3');
    expect(body).toContain('Conflicting claim #4');
    expect(body).toContain('Conflicting claim #5');
  });

  it('isSinglePrLogMemoryPath blocks single-PR numbered filenames while allowing topic files', () => {
    expect(isSinglePrLogMemoryPath('decisions/enso-pr-85-fix.md')).toBe(true);
    expect(isSinglePrLogMemoryPath('experiences/pr-901.md')).toBe(true);
    expect(isSinglePrLogMemoryPath('reviews/pr-108-fileguard.md')).toBe(true);
    expect(isSinglePrLogMemoryPath('decisions/pr_42_notes.md')).toBe(true);

    expect(isSinglePrLogMemoryPath('preferences/pr-workflow.md')).toBe(false);
    expect(isSinglePrLogMemoryPath('decisions/storage-v2.md')).toBe(false);
    expect(isSinglePrLogMemoryPath('experiences/compress-1.md')).toBe(false);
  });

  it('isLowValueOrBloatingUpsert blocks noop_update and oversized_append while allowing genuine slimming', () => {
    const normalDoc = makeDoc({
      body: 'Always run pnpm test:changed before commit.',
    });
    expect(
      isLowValueOrBloatingUpsert({
        existing: normalDoc,
        proposedBody: '  always   run pnpm test:changed before commit. ',
        reason: 'minor edit',
      })
    ).toEqual({ blocked: true, code: 'noop_update' });

    expect(
      isLowValueOrBloatingUpsert({
        existing: normalDoc,
        proposedBody: 'Always run pnpm test:changed before commit (confirmed in latest session).',
        reason: '再次确认现有规则',
      })
    ).toEqual({ blocked: true, code: 'noop_update' });

    const oversized = makeDoc({
      body: 'A'.repeat(3200),
    });
    expect(
      isLowValueOrBloatingUpsert({
        existing: oversized,
        proposedBody: `${oversized.body}\n- PR #999 extra log`,
        reason: 'append new PR note',
      })
    ).toEqual({ blocked: true, code: 'oversized_append' });

    expect(
      isLowValueOrBloatingUpsert({
        existing: oversized,
        proposedBody: 'A'.repeat(1000),
        reason: '瘦身压缩超长主题',
      })
    ).toEqual({ blocked: false });
  });

  it('runDreamCycle advances last_dream_at when all scanned sessions are noop', async () => {
    const store = new MemoryV2Store(makeTempDir());
    expect(store.getMeta('last_dream_at')).toBeNull();

    markSessionPendingDream(store, {
      sessionId: 'sess-noop-1',
      spaceId: 'global',
      sessionFile: 'sess-noop-1.jsonl',
      lastEntryId: 'e1',
    });

    const res = await runDreamCycle(
      store,
      async () => [{ entryId: 'e1', role: 'user', text: '帮我看一下这个 PR #123 的 CI 状态。' }],
      async () => JSON.stringify({ noop: true, rollout_summary: '', raw_memory: '' })
    );

    expect(res.ok).toBe(true);
    expect(res.sessionsScanned).toBe(1);
    expect(res.stage1Noop).toBe(1);
    expect(res.stage2Applied).toBe(0);
    expect(store.getMeta('last_dream_at')).toBeTruthy();
    store.close();
  });
});

describe('review #907: slimming must not let background dreaming rewrite user rules', () => {
  const rules =
    '## 规则\n- 汇报一律使用中文，不要用英文。\n- 提交前必须运行 `pnpm test:changed`。\n- 严禁对 main 执行 force push。\n- 回复保持简短，最多三条要点。';
  const filler = '所有变更保持最小范围，不附带无关重构，合并前确认类型检查、Lint 与单测全绿。';
  const journal = '历史 PR 流水记录：某次提交调整了若干样式与临时测试脚本，无长期约束。'.repeat(55);
  const conflict =
    '## Pending Conflict\n- [2026-12-01] Unconfirmed conflicting claim: 改用 `pnpm test` — reason: observed';
  const nowIso = '2026-12-05T00:00:00.000Z';

  it('keeps an oversized user_stated doc guarded when a "slim" drops or rewrites a user rule', () => {
    const existing = makeDoc({
      relPath: 'preferences/workflow.md',
      category: 'preferences',
      source: 'user_stated',
      body: `${rules}\n\n${journal}`,
    });
    const proposals = [
      `${rules.replace('- 汇报一律使用中文，不要用英文。\n', '')}\n${filler}`,
      `${rules.replace('pnpm test:changed', 'pnpm test')}\n${filler}`,
      `## 规则\n- 汇报使用英文即可，不要啰嗦。\n- 可以直接 force push。\n${filler}${filler}`,
    ];
    for (const proposedBody of proposals) {
      const res = detectHighAuthorityConflictGuard({
        existing,
        proposedBody,
        reason: '瘦身压缩超长主题',
        nowIso,
      });
      expect(res.guarded).toBe(true);
      expect(res.body).toContain('汇报一律使用中文，不要用英文。');
      expect(res.body).toContain('`pnpm test:changed`');
    }
  });

  it('does not let a "clean conflict" reason adopt the pending conflicting claim', () => {
    const existing = makeDoc({
      relPath: 'preferences/workflow.md',
      category: 'preferences',
      source: 'user_stated',
      body: `${rules}\n\n${conflict}`,
    });
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: `${rules.replace('pnpm test:changed', 'pnpm test')}\n${filler}`,
      reason: '清理冲突',
      nowIso,
    });
    expect(res.guarded).toBe(true);
    expect(res.body).toContain('`pnpm test:changed`');
  });

  it('slims an oversized observed decision only when commands survive, keeping its pending conflicts', () => {
    const existing = makeDoc({
      relPath: 'decisions/workflow.md',
      category: 'decisions',
      source: 'observed',
      body: `${rules}\n\n${journal}\n\n${conflict}`,
    });

    const droppedCommand = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: `${rules.replace('提交前必须运行 `pnpm test:changed`。', '提交前跑一遍测试。')}\n${filler}${filler}`,
      reason: '瘦身压缩超长主题',
      nowIso,
    });
    expect(droppedCommand.guarded).toBe(true);
    expect(droppedCommand.body).toContain('`pnpm test:changed`');

    const slim = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: `${rules}\n${filler}`,
      reason: '瘦身压缩超长主题',
      nowIso,
    });
    expect(slim.guarded).toBe(false);
    expect(slim.body).not.toContain('历史 PR 流水记录');
    expect(slim.body).toContain('Unconfirmed conflicting claim: 改用 `pnpm test`');
  });
});

describe('review #907: links memory_read can still resolve are not broken', () => {
  const rulesText =
    '提交前必须运行 `pnpm test:changed`，严禁对 main 执行 force push，所有变更保持最小范围，不附带无关重构，合并前确认类型检查、Lint 与单测全绿。';
  const linkedBody = `${rulesText}参考 [[preferences/communication-style.md]] 与 [[Decisions/Release.md]]。`;
  const strippedBody = rulesText;

  function seedLinkedStore(): MemoryV2Store {
    const store = new MemoryV2Store(makeTempDir());
    // 跨 space：memory_read 默认搜 all，项目文档可以引用全局空间里的主题
    store.writeDoc({
      spaceId: 'global',
      relPath: 'preferences/communication-style.md',
      title: '沟通风格',
      body: '回复保持简短。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'decisions/release.md',
      title: '发版',
      body: '发版前打附注 tag。',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'preferences/workflow.md',
      title: '工作流',
      body: linkedBody,
      source: 'user_stated',
      allowResurrect: true,
    });
    return store;
  }

  it('runDreamStage2 keeps cross-space and case-variant links guarded', async () => {
    const store = seedLinkedStore();
    const complete: Complete = async (sys) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        return JSON.stringify({
          noop: false,
          rollout_summary: '整理链接',
          raw_memory: '- 整理链接',
        });
      }
      return JSON.stringify({
        summary: '修复断链',
        operations: [
          {
            op: 'upsert',
            path: 'preferences/workflow.md',
            title: '工作流',
            body: strippedBody,
            reason: '修复断链',
          },
        ],
      });
    };
    markSessionPendingDream(store, {
      sessionId: 'sess-links-1',
      spaceId: 'proj:enso',
      sessionFile: 'sess-links-1.jsonl',
    });
    await runDreamStage1(
      store,
      {
        sessionId: 'sess-links-1',
        spaceId: 'proj:enso',
        messages: [
          {
            role: 'user',
            text: '我在这个分支跑了一下 pnpm test:changed，顺手整理发版流程文档里的链接。',
          },
        ],
      },
      complete
    );
    await runDreamStage2(store, 'proj:enso', complete, {
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    const doc = store.readDoc('proj:enso', 'preferences/workflow.md');
    expect(doc?.body).toContain('[[preferences/communication-style.md]]');
    expect(doc?.body).toContain('[[Decisions/Release.md]]');
    store.close();
  });

  it('runAgenticDream keeps cross-space and case-variant links guarded', async () => {
    const store = seedLinkedStore();
    let turn = 0;
    const complete: Complete = async () => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'preferences/workflow.md',
          title: '工作流',
          body: strippedBody,
          reason: '修复断链',
        });
      }
      return JSON.stringify({ action: 'finish', summary: 'Done' });
    };
    await runAgenticDream(store, 'proj:enso', complete, {
      sessionsDir: makeTempDir('enso-links-sessions-'),
      allowWithoutSignals: true,
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    const doc = store.readDoc('proj:enso', 'preferences/workflow.md');
    expect(doc?.body).toContain('[[preferences/communication-style.md]]');
    expect(doc?.body).toContain('[[Decisions/Release.md]]');
    store.close();
  });
});

describe('review #907: unchanged body with new metadata is not a no-op', () => {
  const body = '构建前先运行 `pnpm install --frozen-lockfile`，再执行 `pnpm build`。';

  function seedStore(): MemoryV2Store {
    const store = new MemoryV2Store(makeTempDir());
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'experiences/build.md',
      title: '构建步骤',
      keywords: ['build'],
      body,
      source: 'observed',
      allowResurrect: true,
    });
    return store;
  }

  it('runDreamStage2 applies keyword tightening and verified stamps on an unchanged body', async () => {
    const store = seedStore();
    const complete: Complete = async (sys) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        return JSON.stringify({
          noop: false,
          rollout_summary: '核对构建',
          raw_memory: '- 核对构建步骤',
        });
      }
      return JSON.stringify({
        summary: '收紧关键词',
        operations: [
          {
            op: 'upsert',
            path: 'experiences/build.md',
            title: '构建步骤',
            keywords: ['build', '构建', 'frozen-lockfile'],
            body,
            verified: true,
            reason: 'LOW_ADOPTION: tighten keywords',
          },
        ],
      });
    };
    markSessionPendingDream(store, {
      sessionId: 'sess-meta-1',
      spaceId: 'proj:enso',
      sessionFile: 'sess-meta-1.jsonl',
    });
    await runDreamStage1(
      store,
      {
        sessionId: 'sess-meta-1',
        spaceId: 'proj:enso',
        messages: [
          {
            role: 'user',
            text: '我刚按 pnpm install --frozen-lockfile 再 pnpm build 的步骤构建成功了。',
          },
        ],
      },
      complete
    );
    await runDreamStage2(store, 'proj:enso', complete, {
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    const doc = store.readDoc('proj:enso', 'experiences/build.md');
    expect(doc?.keywords).toEqual(expect.arrayContaining(['构建', 'frozen-lockfile']));
    expect(doc?.verifiedAt).toBeTruthy();
    store.close();
  });

  it('runAgenticDream applies keyword tightening and verified stamps on an unchanged body', async () => {
    const store = seedStore();
    let turn = 0;
    const complete: Complete = async () => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'experiences/build.md',
          title: '构建步骤',
          keywords: ['build', '构建', 'frozen-lockfile'],
          body,
          verified: true,
          reason: 'verified against package.json',
        });
      }
      return JSON.stringify({ action: 'finish', summary: 'Done' });
    };
    await runAgenticDream(store, 'proj:enso', complete, {
      sessionsDir: makeTempDir('enso-meta-sessions-'),
      allowWithoutSignals: true,
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    const doc = store.readDoc('proj:enso', 'experiences/build.md');
    expect(doc?.keywords).toEqual(expect.arrayContaining(['构建', 'frozen-lockfile']));
    expect(doc?.verifiedAt).toBeTruthy();
    store.close();
  });

  it('still skips a write that changes neither body nor metadata', () => {
    const existing = makeDoc({ relPath: 'experiences/build.md', category: 'experiences', body });
    expect(
      isLowValueOrBloatingUpsert({
        existing,
        proposedBody: ` ${body}\n`,
        metadata: { title: existing.title, keywords: existing.keywords },
      })
    ).toEqual({ blocked: true, code: 'noop_update' });
  });
});

describe('conflict-guard false-positive polish for merges & broken-link repairs', () => {
  it('allows merging another doc into a high-authority doc that keeps every prior rule while removing a dead link', () => {
    const existingBody = [
      '## 视觉验收标准',
      '- 任何 UI 改动完成后必须通过 CDP 截图目视检查，严禁仅靠单测或口头确认直接宣称完成。',
      '- 重点核对布局对齐、对比度、暗色主题与窗口缩放边界，确认无遮挡、无溢出、无闪烁。',
      '- 截图证据需覆盖默认态、悬停态与错误态，关联参考 [[preferences/deleted.md]] 与 [[preferences/cdp-guide.md]]。',
      '- 发现视觉回归时必须先定位对应组件样式与状态流，禁止使用 `!important` 或硬编码像素值糊弄。',
      '- 每次验收前确认运行 `pnpm dev` 启动的是当前工作区最新构建，避免旧进程缓存造成误判。',
      '- 遇到复杂弹窗或滚动容器时，额外检查键盘焦点、ESC 关闭行为与滚动条遮挡情况，确保交互体验与视觉呈现保持一致。',
      '- 对齐设计稿细节时保留原有间距比例与信息层级，不要引入多余的阴影、边框或动画噪音，保证界面克制耐看。',
      '- 暗色与浅色主题切换后必须复查文本可读性、分割线对比度与图标高亮状态，避免硬编码浅色背景残留。',
      '- 列表虚拟滚动与长文本截断场景需要验证省略号、tooltip 提示以及窄窗口下的换行表现，确保不出现横向溢出。',
      '- 动效与过渡保持克制且响应迅速，严禁在高频交互路径上叠加卡顿动画或导致重排抖动。',
    ].join('\n');
    expect(existingBody.length).toBeGreaterThan(450);

    const existing = makeDoc({
      relPath: 'preferences/ui-visual-acceptance.md',
      category: 'preferences',
      source: 'user_stated',
      body: existingBody,
    });
    const linkTargets = collectWikiLinkTargets([
      { relPath: 'preferences/ui-visual-acceptance.md' },
      { relPath: 'preferences/cdp-guide.md' },
    ]);

    const mergedBody = [
      ...existingBody.replace('[[preferences/deleted.md]] 与 ', '').split('\n'),
      '',
      '## 合并补充：PR 截图上传规范',
      '- 提交 PR 附带视觉证据时，统一通过 `gh pr edit <n> --body-file body.md --attach ./shot.png#说明` 真实上传。',
      '- 严禁提交本地绝对路径、禁止创建图床分支或借助浏览器手工粘贴图片链接。',
      '- 正文中使用相同相对路径引用截图，由 gh CLI 自动改写为公开可访问的 GitHub 附件 URL。',
      '- 若 uploads.github.com 出现服务端 500/502 故障，等待恢复后重试同一命令即可，无需切换方案。',
      '- 截图命名遵循 `<feature>-<state>.png`，便于评审快速对照修改前后的真实渲染效果。',
    ].join('\n');
    expect(mergedBody.length).toBeGreaterThan(existingBody.length);

    const resWithDeadLink = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: mergedBody,
      reason: '合并 PR 截图规范并清理失效链接',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(resWithDeadLink.guarded).toBe(false);
    expect(resWithDeadLink.contested).toBe(false);
    expect(resWithDeadLink.body).toBe(mergedBody);

    // Same merge without any broken link in existing still passes via merge/consolidation exemption
    const existingWithoutDeadLink = makeDoc({
      relPath: 'preferences/ui-visual-acceptance.md',
      category: 'preferences',
      source: 'user_stated',
      body: existingBody.replace('[[preferences/deleted.md]] 与 ', ''),
    });
    const resMergeOnly = detectHighAuthorityConflictGuard({
      existing: existingWithoutDeadLink,
      proposedBody: mergedBody,
      reason: '合并 PR 截图规范到视觉验收文档',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(resMergeOnly.guarded).toBe(false);
    expect(resMergeOnly.contested).toBe(false);
    expect(resMergeOnly.body).toBe(mergedBody);
  });

  it('allows replacing a broken link and appending details, but keeps a user_stated backtick anchor', () => {
    const existingBody = [
      '## 在正确层级做验证',
      '- 排查状态不更新或输入无响应时，不要只盯着当前组件猜测，必须沿完整链路逐层验证。',
      '- 优先使用 CDP 截图、IPC 返回值与持久化文件核对可观察事实，参考 [[experiences/removed-old-note.md]]。',
      '- 启动隔离实例时曾误记旧环境变量 `ENSO_OLD_PROFILE_DIR`，实际需确认与当前版本启动参数一致。',
      '- 严禁在未复现真实链路的情况下直接宣称根因已修复，每次回归都应留下可复现的验证步骤与边界条件记录。',
    ].join('\n');
    const existing = makeDoc({
      relPath: 'experiences/verify-the-right-layer.md',
      category: 'experiences',
      source: 'user_stated',
      body: existingBody,
    });
    const linkTargets = collectWikiLinkTargets([
      { relPath: 'experiences/verify-the-right-layer.md' },
      { relPath: 'preferences/verification-isolation.md' },
    ]);

    const repairedBody = [
      ...existingBody
        .replace('[[experiences/removed-old-note.md]]', '[[preferences/verification-isolation.md]]')
        .split('\n'),
      '- 新增核验：对于跨进程时序问题，需同时检查 worker 事件落盘顺序与 renderer reducer 的 seq 丢弃逻辑。',
    ].join('\n');
    expect(repairedBody.length).toBeGreaterThan(existingBody.length);

    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: repairedBody,
      reason: 'replace broken link',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(res.guarded).toBe(false);
    expect(res.contested).toBe(false);
    expect(res.body).toBe(repairedBody);
    expect(res.body).not.toContain('removed-old-note.md');

    const envVarRewrite = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: repairedBody.replace('`ENSO_OLD_PROFILE_DIR`', '`ENSO_USER_DATA_DIR`'),
      reason: 'update verified env var and replace broken link',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(envVarRewrite.guarded).toBe(true);
    expect(envVarRewrite.body.split('## Pending Conflict')[0]).toContain('`ENSO_OLD_PROFILE_DIR`');
  });

  it('still guards true contradictions (PostgreSQL->MySQL or dropping --frozen-lockfile without merge/broken-link context)', () => {
    const dbDoc = makeDoc({
      body: 'Use PostgreSQL 16 as the primary relational database across all production and staging environments. Never migrate to MySQL without explicit sign-off.',
    });
    const dbRes = detectHighAuthorityConflictGuard({
      existing: dbDoc,
      proposedBody:
        'Use MySQL 8 as the primary relational database across all production and staging environments. Never migrate to SQLite without explicit sign-off.',
      reason: 'observed MySQL 8 in recent local test container',
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(dbRes.guarded).toBe(true);
    expect(dbRes.contested).toBe(true);
    expect(dbRes.body).toContain('PostgreSQL 16');
    expect(dbRes.body).toContain('## Pending Conflict');

    const flagDoc = makeDoc({
      relPath: 'decisions/release.md',
      category: 'decisions',
      source: 'user_stated',
      body: '每次发版前先运行完整构建、静态类型检查、代码规范检查与打包脚本，安装依赖时固定使用 `--frozen-lockfile` 保持锁文件一致，严禁跳过校验直接推送，仅在本地调试阶段可跳过签名步骤。',
    });
    const flagRes = detectHighAuthorityConflictGuard({
      existing: flagDoc,
      proposedBody:
        '每次发版前先运行完整构建、静态类型检查、代码规范检查与打包脚本，安装依赖时保持锁文件一致并加速本地构建流程，严禁跳过校验直接推送，仅在本地调试阶段可跳过签名步骤，同时记录构建耗时便于后续排查性能退化。',
      reason: '合并发版步骤并整理文案',
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(flagRes.guarded).toBe(true);
    expect(flagRes.contested).toBe(true);
    expect(flagRes.body).toContain('`--frozen-lockfile`');
    expect(flagRes.body).toContain('## Pending Conflict');
  });
});

describe('review #913: merge / broken-link wording does not unlock high-authority rewrites', () => {
  const RULES = [
    '## 发版规则',
    '- 提交前必须运行 `pnpm test:changed`，跨模块改动再跑全量 `pnpm typecheck` 与 lint。',
    '- 发布 release 前在 staging 环境跑一轮 smoke 回归，并记录 rollback 步骤与负责人。',
    '- 合并统一用 squash，分支名用 feat/slug 格式，从 origin/main 切出后普通 push。',
    '- PR 描述需写清 Why、改动文件与验证方式，截图走 gh CLI 上传附件。',
  ];
  const STAGING_RULE = RULES[2];
  const DEAD_LINK_LINE =
    '- 历史参考 [[decisions/old-removed.md]]，相关背景见 [[decisions/valid-ref.md]]。';
  const linkTargets = collectWikiLinkTargets([
    { relPath: 'decisions/release.md' },
    { relPath: 'decisions/valid-ref.md' },
  ]);
  const MERGE_REASONS = [
    '合并发版文档',
    '整合规则',
    '归并重复条目',
    '清理冲突',
    'fix link',
    'merge docs',
  ];

  function releaseDoc(source: 'user_stated' | 'observed', body: string) {
    return makeDoc({ relPath: 'decisions/release.md', category: 'decisions', source, body });
  }

  it('keeps a user_stated rule when the model deletes it under a merge/cleanup reason', () => {
    const existing = releaseDoc('user_stated', RULES.join('\n'));
    const withoutStaging = RULES.filter((l) => l !== STAGING_RULE).join('\n');
    for (const reason of MERGE_REASONS) {
      const res = detectHighAuthorityConflictGuard({
        existing,
        proposedBody: withoutStaging,
        reason,
        linkTargets,
        nowIso: '2026-12-09T00:00:00.000Z',
      });
      expect(res.guarded, reason).toBe(true);
      expect(res.body.split('## Pending Conflict')[0], reason).toContain(STAGING_RULE);
    }
  });

  it('keeps a user_stated command when the rewrite also drops a dead link', () => {
    const existing = releaseDoc('user_stated', [...RULES, DEAD_LINK_LINE].join('\n'));
    const proposedBody = [
      ...RULES.map((l) => l.replace('`pnpm test:changed`', '`pnpm test`')),
      '- 相关背景见 [[decisions/valid-ref.md]]。',
    ].join('\n');
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody,
      reason: 'update',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(res.guarded).toBe(true);
    expect(res.body.split('## Pending Conflict')[0]).toContain('`pnpm test:changed`');
  });

  it('keeps an observed command when the rewrite also drops a dead link', () => {
    const existing = releaseDoc('observed', [...RULES, DEAD_LINK_LINE].join('\n'));
    const proposedBody = [
      ...RULES.map((l) => l.replace('`pnpm test:changed`', '`pnpm test`')),
      '- 相关背景见 [[decisions/valid-ref.md]]。',
    ].join('\n');
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody,
      reason: 'fix link',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(res.guarded).toBe(true);
    expect(res.body.split('## Pending Conflict')[0]).toContain('`pnpm test:changed`');
  });

  it('keeps a rule of a short observed decision when the model deletes it under a merge reason', () => {
    const existing = releaseDoc('observed', RULES.join('\n'));
    const res = detectHighAuthorityConflictGuard({
      existing,
      proposedBody: RULES.filter((l) => l !== STAGING_RULE).join('\n'),
      reason: '合并发版文档',
      linkTargets,
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    expect(res.guarded).toBe(true);
    expect(res.body.split('## Pending Conflict')[0]).toContain(STAGING_RULE);
  });

  it('does not adopt a pending conflict claim when the model says it cleaned the conflict up', () => {
    const claim = '发布前不再需要 staging smoke 回归，直接 release。';
    const conflict = `## Pending Conflict\n- [2026-12-01 (s1)] Unconfirmed conflicting claim: ${claim}`;
    for (const source of ['user_stated', 'observed'] as const) {
      const existing = releaseDoc(
        source,
        `${[...RULES, DEAD_LINK_LINE].join('\n')}\n\n${conflict}`
      );
      const proposedBody = [
        ...RULES.map((l) =>
          l === STAGING_RULE ? '- 发布 release 前不再需要 staging smoke 回归，直接上线。' : l
        ),
        '- 相关背景见 [[decisions/valid-ref.md]]。',
      ].join('\n');
      const res = detectHighAuthorityConflictGuard({
        existing,
        proposedBody,
        reason: '清理冲突',
        linkTargets,
        nowIso: '2026-12-09T00:00:00.000Z',
      });
      expect(res.guarded, source).toBe(true);
      expect(res.contested, source).toBe(true);
      expect(res.body.split('## Pending Conflict')[0], source).toContain(STAGING_RULE);
      expect(res.body, source).toContain(claim);
    }
  });
});
