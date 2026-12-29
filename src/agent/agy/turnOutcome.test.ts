import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  AGY_ERROR_STEP_TYPE,
  classifyAgyErrorStepPayload,
  diagnoseAgyTurnOutcome,
  resolveAgyCliDirFromArgs,
  snapshotAgyStepBaseline,
} from './turnOutcome';

describe('turnOutcome', () => {
  it('resolves antigravity-cli dir from --gemini-dir args or falls back to home', () => {
    expect(resolveAgyCliDirFromArgs(['acp', '--gemini-dir=/tmp/enso-ov'], '/Users/demo')).toBe(
      path.join('/tmp/enso-ov', 'antigravity-cli')
    );
    expect(resolveAgyCliDirFromArgs(['acp', '--gemini-dir', '/tmp/enso-ov2'], '/Users/demo')).toBe(
      path.join('/tmp/enso-ov2', 'antigravity-cli')
    );
    expect(resolveAgyCliDirFromArgs(['acp'], '/Users/demo')).toBe(
      path.join('/Users/demo', '.gemini', 'antigravity-cli')
    );
  });

  it('classifies quota, broken thinking signature, invalid media, validation, and transport errors', () => {
    const quota = classifyAgyErrorStepPayload(
      'Error 429, Message: Exhausted capacity on this model, Status: RESOURCE_EXHAUSTED, quotaResetDelay: "12m30s"'
    );
    expect(quota).toMatchObject({
      code: 'QUOTA_EXHAUSTED',
      brokenSession: false,
    });
    expect(quota?.message).toContain('resets in 12m30s');

    const badSig = classifyAgyErrorStepPayload(
      'messages.4.content.0: Invalid `signature` in `thinking` block'
    );
    expect(badSig).toMatchObject({
      code: 'INVALID_THINKING_SIGNATURE',
      brokenSession: true,
    });

    const badMedia = classifyAgyErrorStepPayload('reason: "INVALID_MEDIA"');
    expect(badMedia).toMatchObject({
      code: 'INVALID_MEDIA',
      brokenSession: true,
    });

    const validation = classifyAgyErrorStepPayload(
      '{"reason":"VALIDATION_REQUIRED","validation_url":"https://accounts.google.com/verify"}'
    );
    expect(validation).toMatchObject({
      code: 'VALIDATION_REQUIRED',
      brokenSession: false,
    });
    expect(validation?.message).toContain('https://accounts.google.com/verify');

    const net = classifyAgyErrorStepPayload(
      'There was a network issue connecting to the server, please try again.'
    );
    expect(net).toMatchObject({
      code: 'NETWORK_ERROR',
      brokenSession: false,
    });
  });

  it('reads new ERROR_STEP_TYPE (17) rows from conversation SQLite db after baseline', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'enso-agy-outcome-')));
    try {
      const cliDir = path.join(root, 'antigravity-cli');
      const convDir = path.join(cliDir, 'conversations');
      mkdirSync(convDir, { recursive: true });
      const sessionId = 'conv-test-1234';
      const dbPath = path.join(convDir, `${sessionId}.db`);

      const db = new Database(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
        0,
        14,
        Buffer.from('user-input')
      );
      db.close();

      const baseline = snapshotAgyStepBaseline(cliDir, sessionId);
      expect(baseline).toBe(0);
      expect(
        diagnoseAgyTurnOutcome({
          cliDir,
          sessionId,
          baselineIdx: baseline,
          hasStreamedReply: false,
        })
      ).toBeUndefined();

      const db2 = new Database(dbPath);
      db2
        .prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)')
        .run(
          1,
          AGY_ERROR_STEP_TYPE,
          Buffer.from('Error 429, Message: Model capacity reached, Status: RESOURCE_EXHAUSTED')
        );
      db2.close();

      const diag = diagnoseAgyTurnOutcome({
        cliDir,
        sessionId,
        baselineIdx: baseline,
        hasStreamedReply: false,
      });
      expect(diag).toMatchObject({
        code: 'QUOTA_EXHAUSTED',
        brokenSession: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
