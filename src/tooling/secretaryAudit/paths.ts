import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'enso-code';

/** EnsoCode 的 userData 目录。ENSO_APP_DATA_DIR 可覆盖（测试用临时目录）。 */
export function appDataDir(): string {
  const override = process.env.ENSO_APP_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), APP_NAME);
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), APP_NAME);
}

/** 审计产物目录（真实样本、标注表、成绩单都只落这里，永不进仓库）。ENSO_SECRETARY_AUDIT_DIR 可覆盖。 */
export function auditDir(): string {
  const override = process.env.ENSO_SECRETARY_AUDIT_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(appDataDir(), 'secretary-audit');
}

/** 抽取缓存 AUDIT/data/turns.jsonl */
export function turnsCachePath(): string {
  return path.join(auditDir(), 'data', 'turns.jsonl');
}
