import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AUXILIARY_USAGE_FILE,
  type AuxiliaryUsageInput,
  extractAuxiliaryUsageRecord,
  formatAuxiliaryUsageLine,
  parseAuxiliaryUsageLine,
} from '@shared/usage/auxiliary';
import type { UsageRecord } from '@shared/usage/types';
import { usageLedgerDir } from './ledgerStore';

export function auxiliaryUsagePath(sessionDir: string): string {
  return path.join(usageLedgerDir(sessionDir), AUXILIARY_USAGE_FILE);
}

/** 追加一条已规范化的辅助模型用量记录到 usage-ledger/auxiliary-usage.jsonl。 */
export async function appendAuxiliaryUsage(sessionDir: string, record: UsageRecord): Promise<void> {
  const dir = usageLedgerDir(sessionDir);
  await mkdir(dir, { recursive: true });
  await appendFile(path.join(dir, AUXILIARY_USAGE_FILE), formatAuxiliaryUsageLine(record), 'utf8');
}

/** 将 text-completed / 辅助补全的 token 用量落盘记账；全零消耗跳过并返回 null。 */
export async function recordTextCompletedUsage(
  sessionDir: string,
  input: AuxiliaryUsageInput
): Promise<UsageRecord | null> {
  const record = extractAuxiliaryUsageRecord(input);
  if (!record) return null;
  await appendAuxiliaryUsage(sessionDir, record);
  return record;
}

/** 读取并去重 usage-ledger/auxiliary-usage.jsonl；文件缺失或坏行容错跳过。 */
export async function loadAuxiliaryUsage(sessionDir: string): Promise<UsageRecord[]> {
  let text: string;
  try {
    text = await readFile(auxiliaryUsagePath(sessionDir), 'utf8');
  } catch {
    return [];
  }
  const byId = new Map<string, UsageRecord>();
  for (const line of text.split('\n')) {
    const record = parseAuxiliaryUsageLine(line);
    if (record && !byId.has(record.id)) byId.set(record.id, record);
  }
  return [...byId.values()];
}
