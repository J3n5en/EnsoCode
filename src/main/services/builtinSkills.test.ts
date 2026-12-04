import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ENSO_CONFIG_SKILL_ID } from '@shared/builtinSkills';
import { afterEach, describe, expect, it } from 'vitest';
import {
  enabledBuiltinSkillPaths,
  ensoCliCommand,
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
    expect(content).toContain(
      `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`
    );
    expect(content).not.toContain('node "');

    const firstMtime = statSync(skillFile).mtimeMs;
    const secondDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData);
    expect(secondDir).toBe(skillDir);
    expect(statSync(skillFile).mtimeMs).toBe(firstMtime);
  });

  it('respects disabledBuiltinSkills, user overrides, and picked ids', () => {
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

    // 按勾选圈定（Bot）时只挂勾选的内置 skill，不看全局停用开关
    expect(
      enabledBuiltinSkillPaths(
        { disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] },
        [ENSO_CONFIG_SKILL_ID],
        userData
      )
    ).toEqual([expectedDir]);
    expect(enabledBuiltinSkillPaths({}, [], userData)).toEqual([]);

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

  it('uses enso only when the PATH link is this package shim', () => {
    const root = makeTempUserData();
    const shim = path.join(root, 'shim');
    const link = path.join(root, 'link');
    const elsewhere = path.join(root, 'elsewhere');
    const script = path.join(root, 'enso-cli.mjs');
    const execPath = path.join(root, 'EnsoCode');
    writeFileSync(shim, '#!/bin/sh\n');
    writeFileSync(elsewhere, '#!/bin/sh\n');
    const env = { link, shim, execPath };
    const fallback = `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(execPath)} ${JSON.stringify(script)}`;

    symlinkSync(shim, link);
    expect(ensoCliCommand(script, env)).toBe('enso');

    rmSync(link);
    expect(ensoCliCommand(script, env)).toBe(fallback);

    writeFileSync(link, 'regular');
    expect(ensoCliCommand(script, env)).toBe(fallback);

    rmSync(link);
    symlinkSync(elsewhere, link);
    expect(ensoCliCommand(script, env)).toBe(fallback);
  });

  it('runs config help through the fallback command line without node on PATH', () => {
    const script = fileURLToPath(new URL('../../../scripts/enso-cli.mjs', import.meta.url));
    const command = ensoCliCommand(script, {
      link: path.join(makeTempUserData(), 'missing-enso-link'),
      shim: '/tmp/resources/bin/enso',
      execPath: process.execPath,
    });
    const result = spawnSync('bash', ['-c', `${command} config help`], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('enso config get');
  });
});
