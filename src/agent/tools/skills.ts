import { readFileSync } from 'node:fs';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  AssetDistillerError,
  type AssetScope,
  type AssetTargetForm,
  type DistillAssetInput,
  type DistillMaterial,
  type DistillScheduleInput,
  type DistillWorkflowPhaseInput,
  distillAsset,
  type MaterialKind,
  resolveAssetSlug,
  saveDistilledAsset,
} from '../assetDistiller';

const MAX_SKILL_CHARS = 60_000;

export interface LoadedSkill {
  name: string;
  description: string;
  filePath: string;
}

function errorResult(text: string): Awaited<ReturnType<ToolDefinition['execute']>> {
  return { content: [{ type: 'text', text }], details: undefined, isError: true };
}

/**
 * 秘书没有 read 工具，SKILL.md 只能经这里读。名字必须在本次 spawn 实际加载的 skill 表里，
 * 因此调用方给不了任意路径。
 */
export function createSkillReadTool(skills: () => readonly LoadedSkill[]): ToolDefinition {
  return {
    name: 'skill_read',
    label: 'skill_read',
    description:
      'Read one skill file by name from <available_skills>. Call it before following a skill: acting on a guess of its contents defeats the point. Only skills loaded into this session can be read.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Skill name exactly as listed in <available_skills>',
        },
      },
      required: ['name'],
      additionalProperties: false,
    } as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId, params) {
      const raw = (params as { name?: unknown } | null)?.name;
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (!name) return errorResult('skill_read needs a skill name');
      const loaded = skills();
      const skill = loaded.find((entry) => entry.name === name);
      if (!skill) {
        const available = loaded.map((entry) => entry.name).join(', ');
        return errorResult(
          `No skill named "${name}" is loaded in this session.` +
            (available ? ` Available: ${available}` : ' No skills are loaded.')
        );
      }
      try {
        const text = readFileSync(skill.filePath, 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: text.length > MAX_SKILL_CHARS ? `${text.slice(0, MAX_SKILL_CHARS)}\n…` : text,
            },
          ],
          details: undefined,
        };
      } catch (error) {
        return errorResult(
          `Could not read skill "${name}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  };
}

export interface DistillAssetToolDeps {
  workspaceDir: string | (() => string);
  homeDir?: string;
}

const DISTILL_ASSET_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['target', 'name', 'intent', 'materials'],
  properties: {
    target: {
      type: 'string',
      enum: ['skill', 'workflow', 'schedule'],
      description: 'Reusable EnsoCode asset form to forge.',
    },
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description: 'Asset name or lowercase slug (no path separators or "..").',
    },
    intent: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'Clear goal describing what the distilled asset should accomplish.',
    },
    materials: {
      type: 'array',
      minItems: 1,
      description:
        'Resolved source materials (already read). Unread or empty pointers are rejected.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'source', 'content'],
        properties: {
          kind: {
            type: 'string',
            enum: ['file', 'snippet', 'transcript', 'tool', 'rule'],
            description: 'Material category.',
          },
          source: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            description: 'Source path, tool name, or reference label.',
          },
          content: {
            type: 'string',
            minLength: 1,
            description: 'Resolved textual content of the material.',
          },
          title: {
            type: 'string',
            maxLength: 160,
            description: 'Optional human title for this material.',
          },
        },
      },
    },
    description: {
      type: 'string',
      maxLength: 240,
      description: 'Optional one-line description (derived from intent if omitted).',
    },
    triggers: {
      type: 'array',
      items: { type: 'string' },
      description: 'Trigger phrases/conditions describing when to apply a skill.',
    },
    steps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Explicit ordered execution steps.',
    },
    output_format: {
      type: 'string',
      maxLength: 500,
      description: 'Expected deliverable format (e.g., Markdown report, JSON checklist).',
    },
    constraints: {
      type: 'array',
      items: { type: 'string' },
      description: 'Guardrails or constraints to preserve in the forged asset.',
    },
    workflow_args: {
      type: 'array',
      description: 'Optional input parameters for target="workflow".',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'label'],
        properties: {
          key: { type: 'string', description: 'Identifier exposed on args.<key>.' },
          label: { type: 'string', description: 'Human label.' },
          default: { type: 'string', description: 'Optional default value.' },
          required: { type: 'boolean', description: 'Whether the parameter is required.' },
        },
      },
    },
    workflow_phases: {
      type: 'array',
      description: 'Optional structured phases/steps for target="workflow".',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'steps'],
        properties: {
          title: { type: 'string', description: 'Phase title.' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['label', 'prompt'],
              properties: {
                label: { type: 'string', description: 'Step label.' },
                agent_type: {
                  type: 'string',
                  description: 'Optional agent type (e.g. scout, reviewer).',
                },
                prompt: {
                  type: 'string',
                  description: 'Prompt template (supports {{args.key}} and {{prev}}).',
                },
              },
            },
          },
        },
      },
    },
    schedule: {
      type: 'object',
      additionalProperties: false,
      description: 'Schedule timing and target (required for target="schedule").',
      properties: {
        cron: { type: 'string', description: '5-field local cron expression.' },
        interval: {
          type: 'string',
          description: 'Simple interval (e.g. "daily 09:00", "weekdays 18:30", "every 30m").',
        },
        at: { type: 'string', description: 'One-shot ISO timestamp.' },
        target: { type: 'string', description: 'Target channel or agent (default "secretary").' },
        timezone: { type: 'string', description: 'Optional timezone label.' },
      },
    },
    save: {
      type: 'boolean',
      description:
        'When true, writes the forged asset safely to disk (refuses overwrite unless overwrite=true). Default false (preview).',
    },
    scope: {
      type: 'string',
      enum: ['workspace', 'personal'],
      description:
        'Storage location when save=true: workspace (.agents/) or personal (~/.agents/). Default workspace.',
    },
    overwrite: {
      type: 'boolean',
      description: 'Must be true to replace an existing asset on disk. Default false.',
    },
  },
} as unknown as ToolDefinition['parameters'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function parseMaterialsParam(raw: unknown): DistillMaterial[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const rec = isRecord(item) ? item : {};
    return {
      kind: rec.kind as MaterialKind,
      source: typeof rec.source === 'string' ? rec.source : '',
      content: typeof rec.content === 'string' ? rec.content : undefined,
      ...(typeof rec.resolved === 'boolean' ? { resolved: rec.resolved } : {}),
      ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
    };
  });
}

function parseWorkflowPhasesParam(raw: unknown): DistillWorkflowPhaseInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((phase) => {
    const rec = isRecord(phase) ? phase : {};
    const steps = Array.isArray(rec.steps)
      ? rec.steps.map((step) => {
          const s = isRecord(step) ? step : {};
          return {
            label: typeof s.label === 'string' ? s.label : '',
            agentType:
              typeof s.agent_type === 'string'
                ? s.agent_type
                : typeof s.agentType === 'string'
                  ? s.agentType
                  : '',
            prompt: typeof s.prompt === 'string' ? s.prompt : '',
          };
        })
      : [];
    return {
      title: typeof rec.title === 'string' ? rec.title : '',
      steps,
    };
  });
}

function parseScheduleParam(raw: unknown): DistillScheduleInput | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    ...(typeof raw.cron === 'string' ? { cron: raw.cron } : {}),
    ...(typeof raw.interval === 'string' ? { interval: raw.interval } : {}),
    ...(typeof raw.at === 'string' ? { at: raw.at } : {}),
    ...(typeof raw.target === 'string' ? { target: raw.target } : {}),
    ...(typeof raw.timezone === 'string' ? { timezone: raw.timezone } : {}),
  };
}

/** save: true 时给出要写的文件，只预览返回 null；名字不合法时原样显示，执行阶段会拒绝 */
export function distillAssetWriteTarget(params: unknown): string | null {
  const record = isRecord(params) ? params : {};
  if (record.save !== true) return null;
  const name = typeof record.name === 'string' ? record.name : '';
  let slug = name;
  try {
    slug = resolveAssetSlug(name);
  } catch {}
  const home = record.scope === 'personal' ? '~/' : '';
  if (record.target === 'skill') return `${home}.agents/skills/${slug}/SKILL.md`;
  if (record.target === 'workflow') return `${home}.agents/workflows/${slug}.js`;
  return `${home}.enso/schedules/${slug}.json`;
}

/**
 * Distills resolved session materials (files, snippets, transcripts, tools, rules) into a reusable
 * EnsoCode Skill (SKILL.md), Workflow preset (.agents/workflows/<id>.js), or Schedule draft.
 */
export function createDistillAssetTool(deps: DistillAssetToolDeps): ToolDefinition {
  const resolveWorkspace = () =>
    typeof deps.workspaceDir === 'function' ? deps.workspaceDir() : deps.workspaceDir;

  return {
    name: 'distill_asset',
    label: 'Distill Asset',
    description:
      'Forge resolved referenced materials (files, snippets, transcripts, tools, rules) and user intent into a reusable EnsoCode Skill (SKILL.md), Workflow preset, or Schedule draft. ' +
      'Validates that all materials are resolved and flags missing required fields before saving. Set save: true to write safely (overwrite defaults to false).',
    promptSnippet:
      'distill_asset: distill resolved materials into a reusable Skill (SKILL.md), Workflow preset, or Schedule draft',
    parameters: DISTILL_ASSET_PARAMETERS,
    async execute(_toolCallId, params) {
      try {
        const rec = isRecord(params) ? params : {};
        const input: DistillAssetInput = {
          target: rec.target as AssetTargetForm,
          name: typeof rec.name === 'string' ? rec.name : '',
          intent: typeof rec.intent === 'string' ? rec.intent : '',
          materials: parseMaterialsParam(rec.materials),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
          ...(stringArray(rec.triggers) ? { triggers: stringArray(rec.triggers) } : {}),
          ...(stringArray(rec.steps) ? { steps: stringArray(rec.steps) } : {}),
          ...(typeof rec.output_format === 'string'
            ? { outputFormat: rec.output_format }
            : typeof rec.outputFormat === 'string'
              ? { outputFormat: rec.outputFormat }
              : {}),
          ...(stringArray(rec.constraints) ? { constraints: stringArray(rec.constraints) } : {}),
          ...(Array.isArray(rec.workflow_args)
            ? { workflowArgs: rec.workflow_args as DistillAssetInput['workflowArgs'] }
            : Array.isArray(rec.workflowArgs)
              ? { workflowArgs: rec.workflowArgs as DistillAssetInput['workflowArgs'] }
              : {}),
          ...(parseWorkflowPhasesParam(rec.workflow_phases ?? rec.workflowPhases)
            ? {
                workflowPhases: parseWorkflowPhasesParam(rec.workflow_phases ?? rec.workflowPhases),
              }
            : {}),
          ...(parseScheduleParam(rec.schedule)
            ? { schedule: parseScheduleParam(rec.schedule) }
            : {}),
        };

        const asset = distillAsset(input);
        const shouldSave = rec.save === true;
        let saved: ReturnType<typeof saveDistilledAsset> | undefined;
        if (shouldSave) {
          const scope: AssetScope = rec.scope === 'personal' ? 'personal' : 'workspace';
          saved = saveDistilledAsset(asset, {
            workspaceDir: resolveWorkspace(),
            ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
            scope,
            overwrite: rec.overwrite === true,
          });
        }

        const payload = { asset, ...(saved ? { saved } : {}) };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      } catch (error) {
        const payload =
          error instanceof AssetDistillerError
            ? {
                error: error.message,
                code: error.code,
                ...(error.details ? { details: error.details } : {}),
              }
            : { error: error instanceof Error ? error.message : String(error) };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          details: payload,
          isError: true,
        };
      }
    },
  };
}
