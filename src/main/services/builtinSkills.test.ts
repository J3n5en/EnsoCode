import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ENSO_CONFIG_SKILL_ID } from '@shared/builtinSkills';
import { afterEach, describe, expect, it } from 'vitest';
import {
  enabledBuiltinSkillPaths,
  materializeBuiltinSkill,
  resolveBuiltinSkillEntry,
  visibleBuiltinSkillEntries,
} from './builtinSkills';
import { startConfigCli } from './configCli/server';

const execFileAsync = promisify(execFile);

describe('builtinSkills service', () => {
  const dirs: string[] = [];

  function makeTempUserData(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-builtin-skill-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('materializes enso-config SKILL.md and bundled CLI script idempotently', () => {
    const userData = makeTempUserData();
    const skillDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData);
    expect(skillDir).toBe(path.join(userData, 'builtin-skills', 'enso-config'));

    const skillFile = path.join(skillDir!, 'SKILL.md');
    const scriptFile = path.join(skillDir!, 'scripts', 'enso-cli.mjs');
    expect(existsSync(skillFile)).toBe(true);
    expect(existsSync(scriptFile)).toBe(true);

    const content = readFileSync(skillFile, 'utf8');
    expect(content).toContain('name: enso-config');
    expect(content).toContain(JSON.stringify(scriptFile));

    const firstMtime = statSync(skillFile).mtimeMs;
    const secondDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData);
    expect(secondDir).toBe(skillDir);
    expect(statSync(skillFile).mtimeMs).toBe(firstMtime);
  });

  it('respects disabledBuiltinSkills, user overrides, and explicit presets', () => {
    const userData = makeTempUserData();
    const expectedDir = path.join(userData, 'builtin-skills', 'enso-config');

    expect(enabledBuiltinSkillPaths({}, undefined, userData)).toEqual([expectedDir]);
    expect(
      enabledBuiltinSkillPaths(
        { disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] },
        undefined,
        userData
      )
    ).toEqual([]);
    expect(
      enabledBuiltinSkillPaths(
        { skills: [{ id: 'u1', name: 'enso-config', path: '/tmp/custom' }] },
        undefined,
        userData
      )
    ).toEqual([]);

    // 自定义预设显式指定时忽略全局禁用开关
    expect(
      enabledBuiltinSkillPaths(
        { disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] },
        { id: 'p1', name: 'Custom', skillIds: [ENSO_CONFIG_SKILL_ID], mcpServerIds: [] },
        userData
      )
    ).toEqual([expectedDir]);
    expect(
      enabledBuiltinSkillPaths(
        {},
        { id: 'p2', name: 'Empty', skillIds: [], mcpServerIds: [] },
        userData
      )
    ).toEqual([]);

    expect(resolveBuiltinSkillEntry(ENSO_CONFIG_SKILL_ID, userData)?.path).toBe(expectedDir);
    expect(visibleBuiltinSkillEntries(['enso-config'], userData)).toEqual([]);
  });

  it('runs the materialized CLI script against its owning userData instance without --data-dir', async () => {
    const userData = makeTempUserData();
    const skillDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData)!;
    const scriptFile = path.join(skillDir, 'scripts', 'enso-cli.mjs');

    const state: Record<string, unknown> = { theme: 'light', disabledBuiltinSkills: [] };
    const cli = await startConfigCli(userData, {
      fields: ['theme', 'disabledBuiltinSkills'],
      readState: () => state,
      patch: (field, value) => {
        state[field] = value;
        return { ok: true };
      },
      reload: () => true,
      applyProxy: async () => ({ ok: true }),
    });

    try {
      const env = { ...process.env };
      delete env.ENSO_USER_DATA_DIR;

      const getRes = await execFileAsync(process.execPath, [scriptFile, 'config', 'get', 'theme'], {
        env,
      });
      expect(JSON.parse(getRes.stdout)).toEqual({ ok: true, key: 'theme', value: 'light' });

      const setRes = await execFileAsync(
        process.execPath,
        [scriptFile, 'config', 'set', 'theme', 'dark'],
        { env }
      );
      expect(JSON.parse(setRes.stdout)).toEqual({ ok: true });
      expect(state.theme).toBe('dark');
    } finally {
      cli.close();
    }
  });
});
