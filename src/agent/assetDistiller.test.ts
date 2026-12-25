import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  AssetDistillerError,
  type DistilledScheduleArtifact,
  type DistilledSkillArtifact,
  type DistilledWorkflowArtifact,
  distillAsset,
  saveDistilledAsset,
  saveDistilledScheduleDraft,
  saveDistilledSkill,
  saveDistilledWorkflow,
} from './assetDistiller';
import {
  loadWorkflowPreset,
  resolveWorkflowPresetArgs,
  workflowPresetRoots,
} from './workflowPresets';

let tmpDir: string;
let workspaceDir: string;
let homeDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-asset-distiller-'));
  workspaceDir = path.join(tmpDir, 'workspace');
  homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sampleMaterials = [
  {
    kind: 'file' as const,
    source: 'docs/release-checklist.md',
    content:
      '1. Run pnpm typecheck && pnpm lint\n2. Verify changelog entries\n3. Tag release candidate',
  },
  {
    kind: 'rule' as const,
    source: 'AGENTS.md',
    content: 'Keep changes minimal and run targeted unit tests before finishing.',
  },
];

describe('material validation & gap detection', () => {
  it('rejects empty materials and unread/unresolved pointers', () => {
    expect(() =>
      distillAsset({
        target: 'skill',
        name: 'release-check',
        intent: 'Verify a release branch before tagging',
        materials: [],
      })
    ).toThrowError(AssetDistillerError);

    for (const badMaterial of [
      { kind: 'file' as const, source: 'a.ts', content: '   ' },
      { kind: 'file' as const, source: 'a.ts', content: '[unread]' },
      { kind: 'file' as const, source: 'a.ts', content: 'real text', resolved: false },
    ]) {
      try {
        distillAsset({
          target: 'skill',
          name: 'release-check',
          intent: 'Verify a release branch before tagging',
          materials: [badMaterial],
        });
        expect.unreachable('expected UNRESOLVED_MATERIAL');
      } catch (error) {
        expect(error).toBeInstanceOf(AssetDistillerError);
        expect((error as AssetDistillerError).code).toBe('UNRESOLVED_MATERIAL');
      }
    }
  });

  it('deterministically flags missing schedule timing (blocking) and unclear output format (advisory)', () => {
    const scheduleAsset = distillAsset({
      target: 'schedule',
      name: 'morning-triage',
      intent: 'Check pending PRs and summarize blockers',
      materials: sampleMaterials,
    });
    expect(scheduleAsset.readyToSave).toBe(false);
    expect(
      scheduleAsset.gaps.some(
        (g) => g.code === 'MISSING_SCHEDULE_TIMING' && g.severity === 'blocking'
      )
    ).toBe(true);
    expect(
      scheduleAsset.gaps.some(
        (g) => g.code === 'MISSING_SCHEDULE_TARGET' && g.severity === 'advisory'
      )
    ).toBe(true);
    expect(() => saveDistilledAsset(scheduleAsset, { workspaceDir })).toThrowError(
      /blocking gaps/i
    );

    const skillNoFormat = distillAsset({
      target: 'skill',
      name: 'lint-helper',
      intent: 'Fix lint failures cleanly across modified packages',
      materials: [
        { kind: 'snippet', source: 'session-log', content: 'Run eslint --fix on changed files.' },
      ],
    });
    expect(skillNoFormat.readyToSave).toBe(true);
    expect(skillNoFormat.gaps.some((g) => g.code === 'UNCLEAR_OUTPUT_FORMAT')).toBe(true);
    expect(skillNoFormat.gaps.some((g) => g.code === 'MISSING_TRIGGERS')).toBe(true);
  });

  it('rejects path traversal in asset names', () => {
    for (const badName of ['../escape', 'nested/skill', 'win\\path', '..\\bad']) {
      try {
        distillAsset({
          target: 'skill',
          name: badName,
          intent: 'Generate a skill safely',
          materials: sampleMaterials,
        });
        expect.unreachable(`expected PATH_TRAVERSAL for ${badName}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AssetDistillerError);
        expect((error as AssetDistillerError).code).toBe('PATH_TRAVERSAL');
      }
    }
  });
});

describe('skill distillation & safe persistence', () => {
  it('generates valid SKILL.md with YAML frontmatter, provenance, overwrite protection, and symlink rejection', () => {
    const asset = distillAsset({
      target: 'skill',
      name: 'Release Audit',
      intent: 'Audit release readiness and emit a Markdown checklist report',
      materials: sampleMaterials,
      triggers: ['release audit', 'check release readiness'],
      outputFormat: 'Markdown checklist with pass/fail per gate',
    }) as DistilledSkillArtifact;

    expect(asset.readyToSave).toBe(true);
    expect(asset.slug).toBe('release-audit');
    expect(asset.gaps).toEqual([]);

    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(asset.markdown);
    expect(fmMatch).not.toBeNull();
    const frontmatter = parseYaml(fmMatch![1]) as Record<string, unknown>;
    expect(frontmatter.name).toBe('release-audit');
    expect(frontmatter.triggers).toEqual(['release audit', 'check release readiness']);
    expect(Array.isArray(frontmatter.sources)).toBe(true);
    expect(asset.markdown).toContain('## Provenance');
    expect(asset.markdown).toContain('docs/release-checklist.md');

    const saved = saveDistilledSkill(asset, { workspaceDir, scope: 'workspace' });
    expect(saved.filePath).toBe(
      path.join(workspaceDir, '.agents', 'skills', 'release-audit', 'SKILL.md')
    );
    expect(saved.overwritten).toBe(false);
    expect(fs.readFileSync(saved.filePath, 'utf8')).toBe(asset.markdown);

    // Silent overwrite refused by default
    expect(() => saveDistilledSkill(asset, { workspaceDir, scope: 'workspace' })).toThrowError(
      /already exists/
    );

    // Explicit overwrite succeeds
    const replaced = saveDistilledSkill(asset, {
      workspaceDir,
      scope: 'workspace',
      overwrite: true,
    });
    expect(replaced.overwritten).toBe(true);

    // Personal scope writes under homeDir/.agents/skills
    const personal = saveDistilledSkill(asset, { homeDir, scope: 'personal' });
    expect(personal.filePath).toBe(
      path.join(homeDir, '.agents', 'skills', 'release-audit', 'SKILL.md')
    );

    // Symlink escape rejected
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const symlinkSlug = 'symlink-skill';
    const skillsDir = path.join(workspaceDir, '.agents', 'skills');
    fs.symlinkSync(outsideDir, path.join(skillsDir, symlinkSlug));
    const linkAsset = { ...asset, slug: symlinkSlug };
    expect(() => saveDistilledSkill(linkAsset, { workspaceDir, scope: 'workspace' })).toThrowError(
      /symbolic link/i
    );
  });
});

describe('workflow distillation & workflowPresets compatibility', () => {
  it('forges a workflow preset loadable by workflowPresets.ts with overwrite protection', () => {
    const asset = distillAsset({
      target: 'workflow',
      name: 'PR Gate Check',
      intent: 'Inspect target diff and produce a structured JSON verification report',
      materials: sampleMaterials,
      workflowArgs: [{ key: 'target', label: 'Git ref or branch', default: 'HEAD' }],
      outputFormat: 'JSON report',
    }) as DistilledWorkflowArtifact;

    expect(asset.readyToSave).toBe(true);
    expect(asset.id).toBe('pr-gate-check');

    const saved = saveDistilledWorkflow(asset, { workspaceDir, scope: 'workspace' });
    expect(saved.filePath).toBe(
      path.join(workspaceDir, '.agents', 'workflows', 'pr-gate-check.js')
    );

    const roots = workflowPresetRoots(workspaceDir, { home: homeDir });
    const loaded = loadWorkflowPreset('pr-gate-check', roots);
    expect(loaded).not.toBeNull();
    expect(loaded?.source).toBe('project');
    expect(loaded?.name).toBe('PR Gate Check');
    expect(resolveWorkflowPresetArgs(loaded!, {})).toEqual({
      ok: true,
      args: { target: 'HEAD' },
    });

    // Overwrite refused unless explicit
    expect(() => saveDistilledWorkflow(asset, { workspaceDir, scope: 'workspace' })).toThrowError(
      /already exists/
    );
    expect(
      saveDistilledWorkflow(asset, { workspaceDir, scope: 'workspace', overwrite: true })
        .overwritten
    ).toBe(true);
  });
});

describe('schedule distillation & draft persistence', () => {
  it('normalizes intervals into cron expressions and saves drafts safely', () => {
    const asset = distillAsset({
      target: 'schedule',
      name: 'Weekday Digest',
      intent: 'Summarize merged PRs and produce a concise Markdown digest',
      materials: sampleMaterials,
      outputFormat: 'Markdown digest',
      schedule: {
        interval: 'weekdays 09:30',
        target: 'secretary',
        timezone: 'Asia/Shanghai',
      },
    }) as DistilledScheduleArtifact;

    expect(asset.readyToSave).toBe(true);
    expect(asset.draft.cron).toBe('30 9 * * 1-5');
    expect(asset.draft.interval).toBe('weekdays 09:30');
    expect(asset.draft.target).toBe('secretary');
    expect(asset.draft.enabled).toBe(false);

    const saved = saveDistilledScheduleDraft(asset, { workspaceDir });
    expect(saved.filePath).toBe(
      path.join(workspaceDir, '.enso', 'schedules', 'weekday-digest.json')
    );
    const parsed = JSON.parse(fs.readFileSync(saved.filePath, 'utf8')) as { cron: string };
    expect(parsed.cron).toBe('30 9 * * 1-5');

    expect(() => saveDistilledScheduleDraft(asset, { workspaceDir })).toThrowError(
      /already exists/
    );
  });

  it('refuses to save through a linked .agents or .enso folder that leads out of the workspace', () => {
    const outside = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    for (const name of ['.agents', '.enso']) {
      fs.rmSync(path.join(workspaceDir, name), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(workspaceDir, name));
    }
    const base = {
      name: 'nightly-check',
      intent: 'Check the build every night and write a report',
      materials: [{ kind: 'snippet' as const, source: 'note', content: 'Run the build' }],
      schedule: { cron: '0 2 * * *' },
    };
    for (const target of ['skill', 'workflow', 'schedule'] as const) {
      expect(() =>
        saveDistilledAsset(distillAsset({ ...base, target }), { workspaceDir })
      ).toThrowError(AssetDistillerError);
    }
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each([
    { cron: '99 99 * * *' },
    { cron: '*/0 * * * *' },
    { interval: 'daily 25:00' },
    { interval: 'weekdays 09:75' },
  ])('blocks a schedule that can never fire: %o', (schedule) => {
    const asset = distillAsset({
      target: 'schedule',
      name: 'nightly-check',
      intent: 'Check the build every night and write a report',
      materials: [{ kind: 'snippet', source: 'note', content: 'Run the build' }],
      schedule,
    });
    expect(asset.readyToSave).toBe(false);
  });

  it('rejects invalid cron expressions as blocking gaps', () => {
    const bad = distillAsset({
      target: 'schedule',
      name: 'bad-cron',
      intent: 'Run periodic summary report',
      materials: sampleMaterials,
      schedule: { cron: '* * *' },
    });
    expect(bad.readyToSave).toBe(false);
    expect(
      bad.gaps.some((g) => g.code === 'INVALID_CRON_EXPRESSION' && g.severity === 'blocking')
    ).toBe(true);
  });
});
