import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_SKILL_CONFIG_BYTES } from './skillConfig';

export type SkillConfigWriteResult =
  | { ok: true; bytes: number }
  | { ok: false; error: 'too-large' | 'write-failed' };

export function normalizeSkillDir(skillDir: string): string {
  return path.resolve(skillDir);
}

export function skillConfigKey(skillDir: string): string {
  return createHash('sha256').update(normalizeSkillDir(skillDir)).digest('hex');
}

export function skillConfigDir(dataDir: string): string {
  return path.join(dataDir, 'skill-configs');
}

export function skillConfigFilePath(dataDir: string, skillDir: string): string {
  return path.join(skillConfigDir(dataDir), `${skillConfigKey(skillDir)}.md`);
}

export function readSkillConfigFile(dataDir: string, skillDir: string): string | null {
  try {
    const content = readFileSync(skillConfigFilePath(dataDir, skillDir), 'utf8');
    if (!content.trim()) return null;
    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_CONFIG_BYTES) return null;
    return content;
  } catch {
    return null;
  }
}

export function deleteSkillConfigFile(dataDir: string, skillDir: string): void {
  try {
    rmSync(skillConfigFilePath(dataDir, skillDir), { force: true });
  } catch {}
}

export function writeSkillConfigFile(
  dataDir: string,
  skillDir: string,
  content: string
): SkillConfigWriteResult {
  if (!content.trim()) {
    deleteSkillConfigFile(dataDir, skillDir);
    return { ok: true, bytes: 0 };
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_SKILL_CONFIG_BYTES) return { ok: false, error: 'too-large' };
  const file = skillConfigFilePath(dataDir, skillDir);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    if (process.platform !== 'win32') {
      try {
        chmodSync(file, 0o600);
      } catch {}
    }
    return { ok: true, bytes };
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    return { ok: false, error: 'write-failed' };
  }
}
