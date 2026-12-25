import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlanGraphTool } from './planGraph';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-plan-graph-tool-'));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

function auditSchema(schema: unknown, fieldPath: string, issues: string[]): void {
  if (!schema || typeof schema !== 'object') {
    issues.push(`${fieldPath}: schema is not an object`);
    return;
  }
  const obj = schema as Record<string, unknown>;
  const hasExplicitType =
    'type' in obj ||
    'anyOf' in obj ||
    'oneOf' in obj ||
    'allOf' in obj ||
    'enum' in obj ||
    'const' in obj;
  if (!hasExplicitType) {
    issues.push(`${fieldPath}: missing explicit type`);
  }
  if (obj.properties && typeof obj.properties === 'object') {
    for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
      auditSchema(prop, `${fieldPath}.${key}`, issues);
    }
  }
  if (obj.items && typeof obj.items === 'object') {
    auditSchema(obj.items, `${fieldPath}[]`, issues);
  }
}

describe('createPlanGraphTool', () => {
  const run = async (params: Record<string, unknown>) => {
    const tool = createPlanGraphTool({ workspaceDir, defaultOwner: 'agent-1' });
    return tool.execute('call-1', params as never, undefined, undefined, {} as never);
  };

  it('conforms strictly to toolSchemaContract (object root & typed nested properties)', () => {
    const tool = createPlanGraphTool({ workspaceDir });
    const params = tool.parameters as Record<string, unknown>;
    expect(params.type).toBe('object');
    const issues: string[] = [];
    auditSchema(params, tool.name, issues);
    expect(issues).toEqual([]);
  });

  it('executes create, list, status, ready, claim, submit, and review actions end-to-end', async () => {
    const created = await run({
      action: 'create',
      plan_id: 'dag-demo',
      title: 'DAG Demo',
      goal: 'Ship two-stage work',
      blocks: [
        {
          id: 'step-a',
          title: 'Step A',
          review_gate: true,
          acceptance_criteria: ['Tests pass'],
        },
        {
          id: 'step-b',
          title: 'Step B',
          depends_on: ['step-a'],
          review_gate: false,
        },
      ],
    });
    expect(created.isError).toBeUndefined();
    expect(created.details).toMatchObject({ readyBlocks: ['step-a'] });

    const listed = await run({ action: 'list' });
    expect(listed.isError).toBeUndefined();
    expect((listed.details as { plans: unknown[] }).plans).toHaveLength(1);

    const ready = await run({ action: 'ready', plan_id: 'dag-demo' });
    expect(ready.isError).toBeUndefined();
    expect((ready.details as { ready: Array<{ id: string }> }).ready.map((r) => r.id)).toEqual([
      'step-a',
    ]);

    const claimed = await run({
      action: 'claim',
      plan_id: 'dag-demo',
      block_id: 'step-a',
      owner: 'worker-a',
    });
    expect(claimed.isError).toBeUndefined();
    expect((claimed.details as { block: { status: string } }).block.status).toBe('claimed');

    const submitted = await run({
      action: 'submit',
      plan_id: 'dag-demo',
      block_id: 'step-a',
      owner: 'worker-a',
      report: 'Completed step A',
      evidence: ['vitest passed'],
    });
    expect(submitted.isError).toBeUndefined();
    expect((submitted.details as { block: { status: string } }).block.status).toBe('submitted');

    const reviewed = await run({
      action: 'review',
      plan_id: 'dag-demo',
      block_id: 'step-a',
      decision: 'approve',
      reviewer: 'verifier',
      feedback: 'LGTM',
    });
    expect(reviewed.isError).toBeUndefined();
    expect(reviewed.details).toMatchObject({
      block: { status: 'done' },
      readyBlocks: ['step-b'],
    });

    const status = await run({ action: 'status', plan_id: 'dag-demo' });
    expect(status.isError).toBeUndefined();
    expect((status.details as { summary: { counts: { done: number } } }).summary.counts.done).toBe(
      1
    );
  });

  it('returns structured errors on cycles, traversal IDs, and bad actions', async () => {
    const cycleRes = await run({
      action: 'create',
      plan_id: 'cyclic',
      title: 'Cyclic',
      goal: 'Fail',
      blocks: [
        { id: 'a', title: 'A', depends_on: ['b'] },
        { id: 'b', title: 'B', depends_on: ['a'] },
      ],
    });
    expect(cycleRes.isError).toBe(true);
    expect((cycleRes.details as { code: string }).code).toBe('CYCLE_DETECTED');

    const traversal = await run({ action: 'status', plan_id: '../../etc' });
    expect(traversal.isError).toBe(true);
    expect((traversal.details as { code: string }).code).toBe('INVALID_ID');

    const badAction = await run({ action: 'drop_table' });
    expect(badAction.isError).toBe(true);
  });
});
