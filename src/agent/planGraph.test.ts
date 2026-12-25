import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claimBlock,
  completeBlock,
  createPlan,
  getReadyBlocks,
  listPlans,
  loadPlan,
  PlanGraphError,
  readBlockReport,
  reviewBlock,
  submitBlock,
  summarizePlan,
} from './planGraph';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-plan-graph-'));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('planGraph DAG validation & security', () => {
  it('rejects self-loop and multi-node dependency cycles with typed CYCLE_DETECTED error', () => {
    expect(() =>
      createPlan(workspaceDir, {
        planId: 'self-loop',
        title: 'Self loop',
        goal: 'Should fail',
        blocks: [{ id: 'a', title: 'A', dependsOn: ['a'] }],
      })
    ).toThrowError(PlanGraphError);

    try {
      createPlan(workspaceDir, {
        planId: 'tri-cycle',
        title: 'Cycle',
        goal: 'Should fail',
        blocks: [
          { id: 'a', title: 'A', dependsOn: ['c'] },
          { id: 'b', title: 'B', dependsOn: ['a'] },
          { id: 'c', title: 'C', dependsOn: ['b'] },
        ],
      });
      expect.unreachable('expected CYCLE_DETECTED');
    } catch (error) {
      expect(error).toBeInstanceOf(PlanGraphError);
      const err = error as PlanGraphError;
      expect(err.code).toBe('CYCLE_DETECTED');
      expect(Array.isArray(err.details?.cycle)).toBe(true);
    }
  });

  it('rejects missing dependency IDs cleanly with MISSING_DEPENDENCY', () => {
    try {
      createPlan(workspaceDir, {
        planId: 'missing-dep',
        title: 'Missing dep',
        goal: 'Validate refs',
        blocks: [{ id: 'a', title: 'A', dependsOn: ['ghost'] }],
      });
      expect.unreachable('expected MISSING_DEPENDENCY');
    } catch (error) {
      expect(error).toBeInstanceOf(PlanGraphError);
      const err = error as PlanGraphError;
      expect(err.code).toBe('MISSING_DEPENDENCY');
      expect(err.details?.missingIds).toEqual(['ghost']);
    }
  });

  it('rejects path traversal and invalid plan/block identifiers', () => {
    for (const badId of ['../escape', 'foo/bar', 'a\\b', '.hidden', 'UPPER', 'bad id']) {
      expect(() =>
        createPlan(workspaceDir, {
          planId: badId,
          title: 'Bad id',
          goal: 'Fail safely',
          blocks: [{ id: 'a', title: 'A' }],
        })
      ).toThrowError(PlanGraphError);

      expect(() =>
        createPlan(workspaceDir, {
          planId: 'valid-plan',
          title: 'Bad block id',
          goal: 'Fail safely',
          blocks: [{ id: badId, title: 'A' }],
        })
      ).toThrowError(PlanGraphError);
    }
    expect(fs.existsSync(path.join(workspaceDir, '.enso', 'plans'))).toBe(false);
  });

  it('never follows a symlink out of the workspace, for the store root or for a single report', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-plan-outside-'));
    try {
      const input = { title: 'T', goal: 'G', blocks: [{ id: 'a', title: 'A' }] };
      fs.symlinkSync(outside, path.join(workspaceDir, '.enso'));
      expect(() => createPlan(workspaceDir, { ...input, planId: 'p' })).toThrowError(
        PlanGraphError
      );
      expect(fs.readdirSync(outside)).toEqual([]);

      fs.unlinkSync(path.join(workspaceDir, '.enso'));
      const { planDir } = createPlan(workspaceDir, { ...input, planId: 'p' });
      const secret = path.join(outside, 'secret.txt');
      fs.writeFileSync(secret, 'top secret');
      const report = path.join(planDir, 'blocks', 'a.md');
      fs.unlinkSync(report);
      fs.symlinkSync(secret, report);
      claimBlock(workspaceDir, 'p', 'a', 'me');
      expect(() => submitBlock(workspaceDir, 'p', 'a', { report: 'done' })).toThrowError(
        PlanGraphError
      );
      expect(() => readBlockReport(workspaceDir, 'p', 'a')).toThrowError(PlanGraphError);
      expect(fs.readFileSync(secret, 'utf8')).toBe('top secret');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('works when the workspace itself is reached through a symlink', () => {
    const link = `${workspaceDir}-link`;
    fs.symlinkSync(workspaceDir, link);
    try {
      createPlan(link, { planId: 'p', title: 'T', goal: 'G', blocks: [{ id: 'a', title: 'A' }] });
      expect(loadPlan(workspaceDir, 'p').manifest.planId).toBe('p');
    } finally {
      fs.unlinkSync(link);
    }
  });

  it('rejects duplicate block IDs and duplicate plan IDs', () => {
    expect(() =>
      createPlan(workspaceDir, {
        planId: 'dup-blocks',
        title: 'Dup blocks',
        goal: 'Fail',
        blocks: [
          { id: 'a', title: 'A1' },
          { id: 'a', title: 'A2' },
        ],
      })
    ).toThrowError(PlanGraphError);

    createPlan(workspaceDir, {
      planId: 'unique-plan',
      title: 'Unique',
      goal: 'First',
      blocks: [{ id: 'a', title: 'A' }],
    });
    expect(() =>
      createPlan(workspaceDir, {
        planId: 'unique-plan',
        title: 'Unique again',
        goal: 'Second',
        blocks: [{ id: 'a', title: 'A' }],
      })
    ).toThrowError(/already exists/);
  });
});

describe('planGraph lifecycle, review gates & persistence', () => {
  it('supports parallel independent blocks, dependency unlocking, and rework->approve loop', () => {
    let tick = 0;
    const now = () => new Date(1_700_000_000_000 + ++tick * 1000);

    createPlan(
      workspaceDir,
      {
        planId: 'release-dag',
        title: 'Release DAG',
        goal: 'Build, verify, and ship safely',
        blocks: [
          {
            id: 'api',
            title: 'Implement API',
            description: 'Add endpoint and schema',
            reviewGate: true,
            acceptanceCriteria: ['Typecheck passes', 'Unit tests cover edge cases'],
          },
          {
            id: 'docs',
            title: 'Draft changelog',
            description: 'Summarize release changes',
            reviewGate: false,
          },
          {
            id: 'verify',
            title: 'Integration verify',
            dependsOn: ['api', 'docs'],
            reviewGate: true,
          },
        ],
      },
      { now }
    );

    // Independent root blocks are both ready; dependent block is blocked
    expect(getReadyBlocks(workspaceDir, 'release-dag').map((b) => b.spec.id)).toEqual([
      'api',
      'docs',
    ]);
    expect(() => claimBlock(workspaceDir, 'release-dag', 'verify', 'qa-agent', { now })).toThrow(
      /incomplete dependencies/
    );

    // Two subagents claim independent blocks cleanly
    const claimedApi = claimBlock(workspaceDir, 'release-dag', 'api', 'worker-1', { now });
    const claimedDocs = claimBlock(workspaceDir, 'release-dag', 'docs', 'worker-2', { now });
    expect(claimedApi.block.status).toBe('claimed');
    expect(claimedApi.block.attempt).toBe(1);
    expect(claimedDocs.block.status).toBe('claimed');

    // Double-claiming an already claimed block is rejected
    expect(() => claimBlock(workspaceDir, 'release-dag', 'api', 'worker-3', { now })).toThrow(
      /Cannot claim/
    );

    // Submitting by a different owner is rejected
    expect(() =>
      submitBlock(workspaceDir, 'release-dag', 'api', { owner: 'worker-3', report: 'hijack' })
    ).toThrow(/claimed by/);

    // reviewGate: false auto-completes on submit
    const submittedDocs = submitBlock(
      workspaceDir,
      'release-dag',
      'docs',
      { owner: 'worker-2', report: 'Updated changelog entries.' },
      { now }
    );
    expect(submittedDocs.block.status).toBe('done');
    expect(submittedDocs.block.completedAt).toBeTruthy();

    // verify still blocked until api passes review
    expect(getReadyBlocks(workspaceDir, 'release-dag')).toEqual([]);

    // reviewGate: true lands in submitted
    const submittedApi1 = submitBlock(
      workspaceDir,
      'release-dag',
      'api',
      {
        owner: 'worker-1',
        report: 'Initial endpoint implementation.',
        evidence: ['pnpm typecheck -> 0 errors'],
      },
      { now }
    );
    expect(submittedApi1.block.status).toBe('submitted');

    // Rework requires feedback
    expect(() =>
      reviewBlock(workspaceDir, 'release-dag', 'api', { decision: 'rework', feedback: '  ' })
    ).toThrow(/feedback must not be empty/);

    // Reviewer requests rework
    const reworked = reviewBlock(
      workspaceDir,
      'release-dag',
      'api',
      {
        decision: 'rework',
        reviewer: 'code-reviewer',
        feedback: 'Missing negative test for invalid payload',
      },
      { now }
    );
    expect(reworked.block.status).toBe('rework_required');
    expect(reworked.block.reviewFeedback).toBe('Missing negative test for invalid payload');
    expect(reworked.block.reviewHistory).toHaveLength(1);

    // Rework block appears in ready list with preserved feedback
    const readyAfterRework = getReadyBlocks(workspaceDir, 'release-dag');
    expect(readyAfterRework.map((b) => b.spec.id)).toEqual(['api']);
    expect(readyAfterRework[0]?.state.status).toBe('rework_required');
    expect(readyAfterRework[0]?.state.reviewFeedback).toBe(
      'Missing negative test for invalid payload'
    );

    // Re-claim preserves prior feedback & increments attempt
    const claimedApi2 = claimBlock(workspaceDir, 'release-dag', 'api', 'worker-1', { now });
    expect(claimedApi2.block.attempt).toBe(2);
    expect(claimedApi2.block.reviewFeedback).toBe('Missing negative test for invalid payload');

    submitBlock(
      workspaceDir,
      'release-dag',
      'api',
      {
        owner: 'worker-1',
        report: 'Added negative payload test cases.',
        evidence: ['vitest api.test.ts -> 12 passed'],
      },
      { now }
    );

    // Approve unlocks downstream verify block
    const approved = reviewBlock(
      workspaceDir,
      'release-dag',
      'api',
      { decision: 'approve', reviewer: 'code-reviewer', feedback: 'All criteria satisfied.' },
      { now }
    );
    expect(approved.block.status).toBe('done');
    expect(approved.block.reviewHistory).toHaveLength(2);
    expect(getReadyBlocks(workspaceDir, 'release-dag').map((b) => b.spec.id)).toEqual(['verify']);

    // Verify restart persistence directly from disk files
    const planDir = path.join(workspaceDir, '.enso', 'plans', 'release-dag');
    expect(fs.existsSync(path.join(planDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(planDir, 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(planDir, 'blocks', 'api.md'))).toBe(true);

    const reloaded = loadPlan(workspaceDir, 'release-dag');
    expect(reloaded.state.blocks.api.attempt).toBe(2);
    expect(reloaded.state.blocks.api.status).toBe('done');
    expect(reloaded.state.blocks.api.reviewHistory).toHaveLength(2);

    const apiReport = readBlockReport(workspaceDir, 'release-dag', 'api');
    expect(apiReport).toContain('Attempt 1');
    expect(apiReport).toContain('REWORK REQUIRED');
    expect(apiReport).toContain('Missing negative test for invalid payload');
    expect(apiReport).toContain('Attempt 2');
    expect(apiReport).toContain('APPROVED');

    // Explicit review_passed -> completeBlock -> done path
    claimBlock(workspaceDir, 'release-dag', 'verify', 'qa-agent', { now });
    submitBlock(workspaceDir, 'release-dag', 'verify', { report: 'E2E checks green' }, { now });
    const passedOnly = reviewBlock(
      workspaceDir,
      'release-dag',
      'verify',
      { decision: 'approve', reviewer: 'lead', feedback: 'Looks good', finalize: false },
      { now }
    );
    expect(passedOnly.block.status).toBe('review_passed');
    expect(summarizePlan(passedOnly.plan).completed).toBe(false);

    const finalized = completeBlock(workspaceDir, 'release-dag', 'verify', { now });
    expect(finalized.block.status).toBe('done');
    expect(summarizePlan(finalized.plan).completed).toBe(true);

    // listPlans survives restart and reflects completed state
    const listed = listPlans(workspaceDir);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      planId: 'release-dag',
      totalBlocks: 3,
      completed: true,
    });
  });
});
