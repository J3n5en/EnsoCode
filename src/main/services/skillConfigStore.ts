import path from 'node:path';
import { app } from '@platform';
import {
  deleteSkillConfigFile,
  readSkillConfigFile,
  type SkillConfigWriteResult,
  writeSkillConfigFile,
} from '@shared/skillConfigPath';

export function skillConfigDataDir(): string {
  return path.join(app.getPath('userData'), 'agent');
}

export function readSkillConfig(
  skillDir: string,
  dataDir: string = skillConfigDataDir()
): string | null {
  return readSkillConfigFile(dataDir, skillDir);
}

export function writeSkillConfig(
  skillDir: string,
  content: string,
  dataDir: string = skillConfigDataDir()
): SkillConfigWriteResult {
  return writeSkillConfigFile(dataDir, skillDir, content);
}

export function deleteSkillConfig(skillDir: string, dataDir: string = skillConfigDataDir()): void {
  deleteSkillConfigFile(dataDir, skillDir);
}
