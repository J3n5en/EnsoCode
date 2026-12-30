import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_SKILL_CONFIG_BYTES } from '@shared/skillConfig';
import { skillConfigFilePath } from '@shared/skillConfigPath';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteSkillConfig,
  readSkillConfig,
  skillConfigDataDir,
  writeSkillConfig,
} from './skillConfigStore';

let tmp: string;
let dataDir: string;
let skillDir: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-config-'));
  dataDir = path.join(tmp, 'agent');
  skillDir = path.join(tmp, 'skills', 'review');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: review\n---\n\nbody\n');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('skillConfigStore', () => {
  it('按规范化技能目录 hash 读写配置，不修改技能目录', () => {
    expect(readSkillConfig(skillDir, dataDir)).toBeNull();
    const result = writeSkillConfig(skillDir, 'Use the checklist.', dataDir);
    expect(result).toEqual({ ok: true, bytes: Buffer.byteLength('Use the checklist.') });
    expect(readSkillConfig(skillDir, dataDir)).toBe('Use the checklist.');
    expect(readSkillConfig(`${skillDir}${path.sep}`, dataDir)).toBe('Use the checklist.');
    expect(readSkillConfig(path.join(tmp, 'skills', '.', 'review'), dataDir)).toBe(
      'Use the checklist.'
    );

    const file = skillConfigFilePath(dataDir, skillDir);
    expect(file.startsWith(path.join(dataDir, 'skill-configs'))).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('Use the checklist.');
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: review\n---\n\nbody\n'
    );
  });

  it.skipIf(process.platform === 'win32')('配置文件权限为 0600', () => {
    writeSkillConfig(skillDir, 'private config', dataDir);
    expect(statSync(skillConfigFilePath(dataDir, skillDir)).mode & 0o777).toBe(0o600);
  });

  it('空内容或纯空白删除已有配置', () => {
    writeSkillConfig(skillDir, 'keep', dataDir);
    const file = skillConfigFilePath(dataDir, skillDir);
    expect(writeSkillConfig(skillDir, '   \n', dataDir)).toEqual({ ok: true, bytes: 0 });
    expect(existsSync(file)).toBe(false);
    expect(readSkillConfig(skillDir, dataDir)).toBeNull();
    writeSkillConfig(skillDir, 'again', dataDir);
    deleteSkillConfig(skillDir, dataDir);
    expect(existsSync(file)).toBe(false);
  });

  it('超过上限拒绝且保留旧配置', () => {
    writeSkillConfig(skillDir, 'old', dataDir);
    const result = writeSkillConfig(skillDir, 'x'.repeat(MAX_SKILL_CONFIG_BYTES + 1), dataDir);
    expect(result).toEqual({ ok: false, error: 'too-large' });
    expect(readSkillConfig(skillDir, dataDir)).toBe('old');
  });

  it('默认数据目录是 userData/agent', () => {
    expect(skillConfigDataDir()).toBe(path.join('/tmp/enso-code-test/userData', 'agent'));
  });
});
