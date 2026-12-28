import { parentPort } from 'node:worker_threads';
import { openMemoryV2IndexDb } from './indexDb';
import {
  cleanupMissingSessionFtsFiles,
  deleteSessionFtsRows,
  isSessionFtsRevoked,
  optimizeSessionSearchFts,
  type SessionFtsTarget,
  syncSessionFtsTarget,
} from './sessionSearchIndex';

export interface SessionSearchIndexWorkerRequest {
  id: number;
  dbPath: string;
  targets: SessionFtsTarget[];
  cleanupMissing?: boolean;
  optimize?: boolean;
}

export type SessionSearchIndexWorkerResponse =
  | {
      id: number;
      type: 'target-done';
      sessionId: string;
      mode: 'noop' | 'append' | 'rebuild';
      entries: number;
    }
  | {
      id: number;
      type: 'done';
      indexed: number;
      skipped: number;
      errors: number;
      cleaned: number;
      optimized: boolean;
    }
  | { id: number; type: 'error'; error: string };

if (!parentPort) throw new Error('session search index worker missing parentPort');
const port = parentPort;
let chain = Promise.resolve();

function post(message: SessionSearchIndexWorkerResponse): void {
  port.postMessage(message);
}

async function handle(req: SessionSearchIndexWorkerRequest): Promise<void> {
  let db: ReturnType<typeof openMemoryV2IndexDb> | undefined;
  try {
    db = openMemoryV2IndexDb(req.dbPath);
    let indexed = 0;
    let skipped = 0;
    let errors = 0;
    let sinceCheckpoint = 0;
    for (const target of req.targets) {
      try {
        if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
          deleteSessionFtsRows(db, target.sessionId);
          skipped += 1;
          post({
            id: req.id,
            type: 'target-done',
            sessionId: target.sessionId,
            mode: 'noop',
            entries: 0,
          });
          continue;
        }
        const result = syncSessionFtsTarget(db, target);
        if (result.mode === 'noop') {
          skipped += 1;
        } else {
          indexed += 1;
          sinceCheckpoint += 1;
        }
        post({
          id: req.id,
          type: 'target-done',
          sessionId: target.sessionId,
          mode: result.mode,
          entries: result.entries,
        });
        if (sinceCheckpoint >= 8) {
          sinceCheckpoint = 0;
          try {
            db.pragma('wal_checkpoint(PASSIVE)');
          } catch {}
        }
      } catch {
        errors += 1;
        post({
          id: req.id,
          type: 'target-done',
          sessionId: target.sessionId,
          mode: 'noop',
          entries: 0,
        });
      }
    }
    let cleaned = 0;
    if (req.cleanupMissing) {
      try {
        cleaned = cleanupMissingSessionFtsFiles(db);
      } catch {}
    }
    let optimized = false;
    if (req.optimize && indexed > 0) {
      optimizeSessionSearchFts(db);
      optimized = true;
    }
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch {}
    post({ id: req.id, type: 'done', indexed, skipped, errors, cleaned, optimized });
  } catch (error) {
    post({
      id: req.id,
      type: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

port.on('message', (message: unknown) => {
  const req = message as SessionSearchIndexWorkerRequest;
  if (!req || typeof req !== 'object' || typeof req.dbPath !== 'string') return;
  chain = chain.then(() => handle(req));
});
