import { existsSync, type FSWatcher, mkdirSync, watch } from 'node:fs';
import type { ArtifactChangedEvent } from '@shared/artifacts';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { artifactSessionDir, listArtifactSnapshots } from '../../../agent/artifacts/store';
import { broadcastToRenderers } from '../renderers';

const DEBOUNCE_MS = 140;

interface WatchEntry {
  watchers: FSWatcher[];
  refCount: number;
  timer: ReturnType<typeof setTimeout> | null;
  lastSignature: string;
}

function snapshotSignature(snapshots: ReturnType<typeof listArtifactSnapshots>): string {
  return JSON.stringify(
    snapshots.map((s) => [
      s.relPath,
      s.mtimeMs,
      s.size,
      s.metadata.version,
      s.metadata.approvalStatus,
      s.metadata.reviewState,
      s.commentCount,
      s.changedCommentCount,
      s.versionCount,
    ])
  );
}

export class ArtifactWatchManager {
  private readonly entries = new Map<string, WatchEntry>();

  constructor(private readonly agentDataDir: () => string) {}

  watch(conversationId: string): void {
    const existing = this.entries.get(conversationId);
    if (existing) {
      existing.refCount += 1;
      return;
    }
    const dataDir = this.agentDataDir();
    const dir = artifactSessionDir(dataDir, conversationId);
    if (!dir) return;
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    } catch {
      return;
    }
    const entry: WatchEntry = {
      watchers: [],
      refCount: 1,
      timer: null,
      lastSignature: snapshotSignature(listArtifactSnapshots(dataDir, conversationId)),
    };
    const trigger = () => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.emitNow(conversationId);
      }, DEBOUNCE_MS);
      entry.timer.unref?.();
    };
    try {
      const w = watch(dir, { recursive: true }, trigger);
      w.on('error', () => {});
      entry.watchers.push(w);
    } catch {
      // 某些 Linux 环境不支持 recursive watch，退化为顶层目录监听
      try {
        const w = watch(dir, trigger);
        w.on('error', () => {});
        entry.watchers.push(w);
      } catch {}
    }
    this.entries.set(conversationId, entry);
  }

  unwatch(conversationId: string): void {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount > 0) return;
    this.closeEntry(conversationId, entry);
  }

  release(conversationId: string): void {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    this.closeEntry(conversationId, entry);
  }

  notifyChanged(conversationId: string): void {
    this.emitNow(conversationId, true);
  }

  dispose(): void {
    for (const [id, entry] of this.entries) {
      this.closeEntry(id, entry);
    }
  }

  private emitNow(conversationId: string, force = false): void {
    const snapshots = listArtifactSnapshots(this.agentDataDir(), conversationId);
    const sig = snapshotSignature(snapshots);
    const entry = this.entries.get(conversationId);
    if (!force && entry && entry.lastSignature === sig) return;
    if (entry) entry.lastSignature = sig;
    const payload: ArtifactChangedEvent = { conversationId, snapshots };
    broadcastToRenderers(IPC_CHANNELS.ARTIFACTS_CHANGED, payload);
  }

  private closeEntry(conversationId: string, entry: WatchEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    for (const w of entry.watchers) {
      try {
        w.close();
      } catch {}
    }
    this.entries.delete(conversationId);
  }
}
