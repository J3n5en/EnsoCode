import { createHash } from 'node:crypto';
import path from 'node:path';
import { MEMORY_SNAPSHOT_SIDECAR_DIR } from '@shared/memory/v2';

/** 按 sessionId 生成安全侧车文件路径（冻结快照与每轮召回开关跨进程共享） */
export function memorySnapshotSidecarPath(dataDir: string, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 32);
  return path.join(dataDir, MEMORY_SNAPSHOT_SIDECAR_DIR, `${digest}.json`);
}
