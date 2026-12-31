import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ResourceDiagnostic, Skill } from '@earendil-works/pi-coding-agent';
import { injectSkillConfig } from '@shared/skillConfig';
import { readSkillConfigFile, skillConfigKey } from '@shared/skillConfigPath';

export function skillOverlaySessionDir(dataDir: string, sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  return path.join(dataDir, 'skill-overlays', key);
}

export function removeSkillOverlaySessionDir(dataDir: string, sessionId: string): void {
  const root = path.join(path.resolve(dataDir), 'skill-overlays');
  const dir = path.resolve(skillOverlaySessionDir(dataDir, sessionId));
  if (!dir.startsWith(`${root}${path.sep}`)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

export function createSkillConfigOverride(options: { dataDir: string; overlayDir: string }) {
  return (base: {
    skills: Skill[];
    diagnostics: ResourceDiagnostic[];
  }): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } => {
    const skills = base.skills.map((skill) => {
      if (path.basename(skill.filePath) !== 'SKILL.md') return skill;
      const config = readSkillConfigFile(options.dataDir, skill.baseDir);
      if (!config) return skill;
      try {
        const original = readFileSync(skill.filePath, 'utf8');
        const content = injectSkillConfig(original, config, skill.baseDir);
        const dir = path.join(options.overlayDir, skillConfigKey(skill.baseDir));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const overlayPath = path.join(dir, 'SKILL.md');
        writeFileSync(overlayPath, content, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try {
            chmodSync(overlayPath, 0o600);
          } catch {}
        }
        return { ...skill, filePath: overlayPath };
      } catch {
        return skill;
      }
    });
    return { ...base, skills };
  };
}
