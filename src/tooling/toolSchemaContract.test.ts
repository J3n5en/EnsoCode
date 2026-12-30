import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createApplyPatchTool } from '../agent/applyPatch/tool';
import { createArtifactTool } from '../agent/artifacts/tool';
import { createAskTool } from '../agent/ask';
import { createTaskTools } from '../agent/backgroundTasks';
import { createNormalizedEditTool } from '../agent/editTool';
import { createExploreFoldTools } from '../agent/exploreFold';
import { createGoalTools } from '../agent/goal';
import { createMessageCoworkerTool } from '../agent/messageCoworker';
import { createMessageMainTool } from '../agent/messageMain';
import { createSubmitPlanTool } from '../agent/planMode';
import { createReminderTools } from '../agent/reminders';
import { createUnifiedSubagentTool } from '../agent/subagent';
import { createTodoTool } from '../agent/todo';
import { createBrowserTools } from '../agent/tools/browser';
import { createComputerTool } from '../agent/tools/computer';
import { createDelegationTools } from '../agent/tools/delegation';
import { createGroupHistoryTool } from '../agent/tools/groupHistory';
import { createGroupTasksTool } from '../agent/tools/groupTasks';
import { createImageGenTool } from '../agent/tools/imageGen';
import { createImageViewTool } from '../agent/tools/imageView';
import { createMemoryTools } from '../agent/tools/memory';
import { createPlanGraphTool } from '../agent/tools/planGraph';
import { createRoutineProposeTool } from '../agent/tools/routinePropose';
import { createSecretaryTools } from '../agent/tools/secretary';
import { createSendImageTool } from '../agent/tools/sendImage';
import { createSilenceTurnTool } from '../agent/tools/silenceTurn';
import { createDistillAssetTool, createSkillReadTool } from '../agent/tools/skills';
import { createWebTools } from '../agent/tools/web';
import { createTurnDiscardTools } from '../agent/turnDiscard';
import { createWorkflowTool } from '../agent/workflow';

function auditJsonSchema(schema: unknown, fieldPath: string, issues: string[]): void {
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
    issues.push(`${fieldPath}: missing explicit type / enum / const / anyOf / oneOf`);
  }
  if (obj.properties && typeof obj.properties === 'object') {
    for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
      auditJsonSchema(prop, `${fieldPath}.${key}`, issues);
    }
  }
  if (obj.items && typeof obj.items === 'object') {
    if (Array.isArray(obj.items)) {
      for (const [index, item] of obj.items.entries()) {
        auditJsonSchema(item, `${fieldPath}[${index}]`, issues);
      }
    } else {
      auditJsonSchema(obj.items, `${fieldPath}[]`, issues);
    }
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = obj[combinator];
    if (Array.isArray(branches)) {
      for (const [index, branch] of branches.entries()) {
        auditJsonSchema(branch, `${fieldPath}.${combinator}[${index}]`, issues);
      }
    }
  }
}

function collectBuiltinTools(): ToolDefinition[] {
  const stub = new Proxy(() => [], { get: () => stub }) as never;
  return [
    createTodoTool(),
    createArtifactTool({ agentDataDir: '/tmp/agent', conversationId: 'conv-schema' }),
    createAskTool(stub),
    createSilenceTurnTool(),
    createGroupHistoryTool(stub),
    createGroupTasksTool(stub),
    createRoutineProposeTool(stub),
    ...createBrowserTools(stub),
    createComputerTool(stub),
    ...createDelegationTools(stub),
    createImageGenTool(stub),
    createImageViewTool({ cwd: '/tmp' }),
    createSendImageTool(stub, '/tmp', stub),
    createSkillReadTool(() => []),
    createPlanGraphTool({ workspaceDir: '/tmp' }),
    createDistillAssetTool({ workspaceDir: '/tmp' }),
    ...createWebTools(stub),
    ...createMemoryTools(stub),
    ...createGoalTools(stub),
    createSubmitPlanTool(stub, () => 'id'),
    createUnifiedSubagentTool({ models: [], agentTypes: [], invoke: async () => ({}) } as never),
    createMessageCoworkerTool(stub),
    createMessageMainTool(stub, 'worker'),
    createApplyPatchTool({ cwd: '/tmp' }),
    createNormalizedEditTool('/tmp'),
    ...createReminderTools(stub, 's1', { now: () => 0, maxDelayMs: 60_000 } as never),
    createWorkflowTool({ models: [], agentTypes: [] } as never),
    ...createSecretaryTools(stub),
    ...createExploreFoldTools(stub),
    ...createTurnDiscardTools(stub),
    ...createTaskTools({ limits: { taskWaitMaxMs: 60_000 }, owns: () => true } as never),
  ];
}

describe('内置 LLM 工具 schema 完整性', () => {
  it('每个工具顶层为 object 且所有嵌套属性均声明明确类型', () => {
    const tools = collectBuiltinTools();
    expect(tools.length).toBeGreaterThan(100);
    const issues: string[] = [];
    for (const tool of tools) {
      const params = tool.parameters as Record<string, unknown> | undefined;
      if (params?.type !== 'object') {
        issues.push(`${tool.name}: top-level parameters.type must be 'object'`);
      }
      auditJsonSchema(params, tool.name, issues);
    }
    expect(issues).toEqual([]);
  });

  it('负测：缺少 type 的松散属性会被契约门禁捕获', () => {
    const issues: string[] = [];
    auditJsonSchema(
      { type: 'object', properties: { params: { description: 'untyped payload' } } },
      'sample_tool',
      issues
    );
    expect(issues).toEqual([
      'sample_tool.params: missing explicit type / enum / const / anyOf / oneOf',
    ]);
  });
});
