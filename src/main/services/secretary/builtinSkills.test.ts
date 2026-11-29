import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_SECRETARY_SKILLS,
  findBuiltinSecretarySkill,
  materializeBuiltinSkills,
} from './builtinSkills';
import { secretarySkillViews } from './skills';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('builtin secretary skills', () => {
  it('物化全部启用的内置 SOP 技能，尊重停用名单与同名自有技能覆盖', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'enso-sec-builtin-'));
    dirs.push(base);
    const loaded = materializeBuiltinSkills(
      base,
      ['local-trigger-setup'],
      new Set(['pr-review-and-merge'])
    );
    const names = loaded.map((dir) => path.basename(dir));
    expect(names).not.toContain('local-trigger-setup');
    expect(names).not.toContain('pr-review-and-merge');
    expect(names).toContain('task-orchestration');
    expect(names).toContain('session-triage-and-rescue');
    expect(names).toContain('daily-brief-and-cleanup');
    for (const dir of loaded) {
      const file = path.join(dir, 'SKILL.md');
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain('---');
    }
  });

  it('secretarySkillViews 将内置技能列在自有与全局之间，同名自有技能覆盖内置', () => {
    const views = secretarySkillViews({
      own: [{ name: 'pr-review-and-merge', description: 'custom', body: '# custom' }],
      builtin: BUILTIN_SECRETARY_SKILLS,
      disabledOwn: ['daily-brief-and-cleanup'],
      global: [{ id: 'g1', name: 'global-one', description: 'g' }],
      enabledGlobalIds: ['g1'],
    });
    expect(views.filter((v) => v.name === 'pr-review-and-merge')).toHaveLength(1);
    expect(views.find((v) => v.name === 'pr-review-and-merge')?.source).toBe('own');
    expect(views.find((v) => v.name === 'daily-brief-and-cleanup')).toMatchObject({
      source: 'builtin',
      enabled: false,
    });
    expect(views.find((v) => v.name === 'task-orchestration')).toMatchObject({
      source: 'builtin',
      enabled: true,
    });
    expect(findBuiltinSecretarySkill('task-orchestration')?.name).toBe('task-orchestration');
  });
});
