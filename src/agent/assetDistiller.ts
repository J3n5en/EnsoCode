import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nextRun, parseCron } from '@shared/bots/cron';
import {
  isWorkflowPresetId,
  type WorkflowDesign,
  type WorkflowDesignPhase,
  type WorkflowDesignStep,
  type WorkflowPresetArg,
  type WorkflowPresetDraft,
} from '@shared/types/workflow';
import { generateWorkflowScript, parseWorkflowDesign } from '@shared/workflowDesign';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { resolvesInside } from './containedPath';
import {
  parseWorkflowPreset,
  parseWorkflowPresetDraft,
  saveWorkflowPresetFile,
  serializeWorkflowPreset,
} from './workflowPresets';

export type AssetTargetForm = 'skill' | 'workflow' | 'schedule';
export type MaterialKind = 'file' | 'snippet' | 'transcript' | 'tool' | 'rule';
export type AssetScope = 'workspace' | 'personal';
export type DistillGapSeverity = 'blocking' | 'advisory';

export interface DistillMaterial {
  kind: MaterialKind;
  source: string;
  content?: string;
  resolved?: boolean;
  title?: string;
}

export interface DistillProvenance {
  kind: MaterialKind;
  source: string;
  title?: string;
  charCount: number;
  lineCount: number;
  digest: string;
}

export interface DistillGap {
  field: string;
  severity: DistillGapSeverity;
  code: string;
  message: string;
}

export interface DistillWorkflowStepInput {
  label: string;
  agentType?: string;
  prompt: string;
}

export interface DistillWorkflowPhaseInput {
  title: string;
  steps: readonly DistillWorkflowStepInput[];
}

export interface DistillScheduleInput {
  cron?: string;
  interval?: string;
  at?: string;
  target?: string;
  timezone?: string;
}

export interface DistillAssetInput {
  target: AssetTargetForm;
  name: string;
  intent: string;
  materials: readonly DistillMaterial[];
  description?: string;
  triggers?: readonly string[];
  steps?: readonly string[];
  outputFormat?: string;
  constraints?: readonly string[];
  workflowArgs?: readonly WorkflowPresetArg[];
  workflowPhases?: readonly DistillWorkflowPhaseInput[];
  schedule?: DistillScheduleInput;
}

export interface DistilledSkillArtifact {
  target: 'skill';
  slug: string;
  name: string;
  description: string;
  triggers: string[];
  steps: string[];
  markdown: string;
  provenance: DistillProvenance[];
  gaps: DistillGap[];
  readyToSave: boolean;
}

export interface DistilledWorkflowArtifact {
  target: 'workflow';
  id: string;
  draft: WorkflowPresetDraft;
  serialized: string;
  provenance: DistillProvenance[];
  gaps: DistillGap[];
  readyToSave: boolean;
}

export interface DistilledScheduleDraft {
  id: string;
  name: string;
  description: string;
  cron?: string;
  interval?: string;
  at?: string;
  timezone?: string;
  prompt: string;
  target: string;
  enabled: boolean;
  provenance: DistillProvenance[];
}

export interface DistilledScheduleArtifact {
  target: 'schedule';
  id: string;
  draft: DistilledScheduleDraft;
  provenance: DistillProvenance[];
  gaps: DistillGap[];
  readyToSave: boolean;
}

export type DistilledAsset =
  | DistilledSkillArtifact
  | DistilledWorkflowArtifact
  | DistilledScheduleArtifact;

export interface SaveAssetOptions {
  workspaceDir?: string;
  homeDir?: string;
  scope?: AssetScope;
  /** Explicit directory override (useful for tests or custom roots). */
  rootDir?: string;
  overwrite?: boolean;
}

export interface SaveAssetResult {
  target: AssetTargetForm;
  id: string;
  filePath: string;
  overwritten: boolean;
}

export type AssetDistillerErrorCode =
  | 'INVALID_INPUT'
  | 'EMPTY_MATERIALS'
  | 'UNRESOLVED_MATERIAL'
  | 'BLOCKING_GAPS'
  | 'INVALID_SLUG'
  | 'PATH_TRAVERSAL'
  | 'ALREADY_EXISTS'
  | 'WRITE_FAILED';

export class AssetDistillerError extends Error {
  readonly code: AssetDistillerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AssetDistillerErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AssetDistillerError';
    this.code = code;
    this.details = details;
  }
}

const VALID_KINDS = new Set<MaterialKind>(['file', 'snippet', 'transcript', 'tool', 'rule']);
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UNRESOLVED_SENTINEL_RE =
  /^(?:\[(?:unread|unresolved|todo|placeholder)\]|<(?:unread|unresolved|placeholder)>)$/i;
const OUTPUT_FORMAT_HINT_RE =
  /\b(?:markdown|json|yaml|csv|table|report|summary|checklist|diff|patch|html|text|file|artifact|skill|workflow)\b|输出|格式|报告|清单|摘要|表格/i;
const PARAM_HINT_RE = /\b(?:target|branch|scope|module|file|directory|repo|path|pr|commit)\b/i;
const SIMPLE_INTERVAL_RE =
  /^(?:hourly|daily(?:\s+\d{1,2}:\d{2})?|weekdays(?:\s+\d{1,2}:\d{2})?|weekly(?:\s+[a-z]+)?(?:\s+\d{1,2}:\d{2})?|every\s+\d+\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days))$/i;

export function isSafeAssetSlug(slug: string): boolean {
  return SAFE_SLUG_RE.test(slug);
}

/**
 * Strictly validates an explicit asset slug, rejecting path traversal, separators, dots, and unsafe chars.
 * For human display names (like "Release Checklist"), converts to a safe kebab-case slug only when no
 * traversal tokens (`..`, `/`, `\`) are present.
 */
export function resolveAssetSlug(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new AssetDistillerError('INVALID_SLUG', 'Asset name must be a string');
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new AssetDistillerError('INVALID_SLUG', 'Asset name must not be empty');
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw new AssetDistillerError(
      'PATH_TRAVERSAL',
      `Asset name "${trimmed}" contains forbidden path characters`,
      { name: trimmed }
    );
  }
  if (isSafeAssetSlug(trimmed)) return trimmed;
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  if (!slug || !isSafeAssetSlug(slug)) {
    throw new AssetDistillerError(
      'INVALID_SLUG',
      `Could not derive a valid lowercase ASCII slug from "${trimmed}"`,
      { name: trimmed }
    );
  }
  return slug;
}

export function validateMaterials(materials: readonly DistillMaterial[]): {
  resolved: Array<DistillMaterial & { content: string }>;
  provenance: DistillProvenance[];
} {
  if (!Array.isArray(materials) || materials.length === 0) {
    throw new AssetDistillerError(
      'EMPTY_MATERIALS',
      'At least one resolved material is required before distilling an asset'
    );
  }

  const resolved: Array<DistillMaterial & { content: string }> = [];
  const provenance: DistillProvenance[] = [];

  for (let i = 0; i < materials.length; i++) {
    const item = materials[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AssetDistillerError('INVALID_INPUT', `materials[${i}] must be an object`);
    }
    if (!VALID_KINDS.has(item.kind)) {
      throw new AssetDistillerError(
        'INVALID_INPUT',
        `materials[${i}] has invalid kind "${String(item.kind)}"`
      );
    }
    const source = typeof item.source === 'string' ? item.source.trim() : '';
    if (!source || source.length > 512) {
      throw new AssetDistillerError(
        'INVALID_INPUT',
        `materials[${i}] must have a non-empty source label (max 512 chars)`
      );
    }
    if (item.resolved === false) {
      throw new AssetDistillerError(
        'UNRESOLVED_MATERIAL',
        `Material "${source}" is marked unresolved; read its contents before distilling`,
        { source, index: i }
      );
    }
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content || UNRESOLVED_SENTINEL_RE.test(content)) {
      throw new AssetDistillerError(
        'UNRESOLVED_MATERIAL',
        `Material "${source}" has empty or unread content; resolve it before distilling`,
        { source, index: i }
      );
    }

    const digest = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12);
    const lineCount = content.split(/\r?\n/).length;
    const title =
      typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined;

    resolved.push({
      kind: item.kind,
      source,
      content,
      resolved: true,
      ...(title ? { title } : {}),
    });
    provenance.push({
      kind: item.kind,
      source,
      ...(title ? { title } : {}),
      charCount: content.length,
      lineCount,
      digest,
    });
  }

  return { resolved, provenance };
}

export function isValidCronExpression(expr: string): boolean {
  const cron = parseCron(expr);
  return cron !== undefined && nextRun(cron, Date.now()) !== undefined;
}

function isValidInterval(interval: string): boolean {
  if (!SIMPLE_INTERVAL_RE.test(interval)) return false;
  if (/^every\s+0+(?!\d)/i.test(interval)) return false;
  const time = /(\d{1,2}):(\d{2})$/.exec(interval);
  return !time || (Number(time[1]) <= 23 && Number(time[2]) <= 59);
}

export function normalizeIntervalToCron(interval: string): string | undefined {
  const text = interval.trim().toLowerCase();
  if (text === 'hourly') return '0 * * * *';
  const daily = /^daily(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (daily) {
    const hour = daily[1] ? Number(daily[1]) : 9;
    const minute = daily[2] ? Number(daily[2]) : 0;
    if (hour <= 23 && minute <= 59) return `${minute} ${hour} * * *`;
  }
  const weekdays = /^weekdays(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (weekdays) {
    const hour = weekdays[1] ? Number(weekdays[1]) : 9;
    const minute = weekdays[2] ? Number(weekdays[2]) : 0;
    if (hour <= 23 && minute <= 59) return `${minute} ${hour} * * 1-5`;
  }
  const everyMin = /^every\s+(\d+)\s*(?:m|min|mins|minute|minutes)$/.exec(text);
  if (everyMin) {
    const n = Number(everyMin[1]);
    if (n >= 1 && n <= 59) return `*/${n} * * * *`;
  }
  const everyHour = /^every\s+(\d+)\s*(?:h|hr|hrs|hour|hours)$/.exec(text);
  if (everyHour) {
    const n = Number(everyHour[1]);
    if (n >= 1 && n <= 23) return `0 */${n} * * *`;
  }
  return undefined;
}

function extractCandidateSteps(
  materials: readonly (DistillMaterial & { content: string })[]
): string[] {
  const steps: string[] = [];
  for (const mat of materials) {
    for (const rawLine of mat.content.split(/\r?\n/)) {
      const line = rawLine.trim();
      const match = /^(?:\d+[.)]\s+|-\s+\[[ xX]\]\s+|-\s+)(.{6,220})$/.exec(line);
      if (match) {
        const candidate = match[1].trim();
        if (!steps.includes(candidate)) steps.push(candidate);
      }
      if (steps.length >= 10) return steps;
    }
  }
  return steps;
}

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sanitizeCommentText(value: string): string {
  return value.replaceAll('*/', '* /');
}

export function detectDistillGaps(
  input: DistillAssetInput,
  resolvedMaterials: readonly (DistillMaterial & { content: string })[]
): DistillGap[] {
  const gaps: DistillGap[] = [];
  const intent = typeof input.intent === 'string' ? input.intent.trim() : '';

  if (intent.length < 8) {
    gaps.push({
      field: 'intent',
      severity: 'blocking',
      code: 'MISSING_INTENT',
      message:
        'Intent must be a clear description of what the distilled asset should accomplish (at least 8 characters).',
    });
  }

  try {
    resolveAssetSlug(input.name);
  } catch (error) {
    gaps.push({
      field: 'name',
      severity: 'blocking',
      code: error instanceof AssetDistillerError ? error.code : 'INVALID_SLUG',
      message: error instanceof Error ? error.message : 'Invalid asset name',
    });
  }

  const explicitSteps = (input.steps ?? []).map((s) => s.trim()).filter(Boolean);
  const hasOutputFormat =
    Boolean(input.outputFormat?.trim()) ||
    OUTPUT_FORMAT_HINT_RE.test(intent) ||
    explicitSteps.some((step) => OUTPUT_FORMAT_HINT_RE.test(step));

  if (!hasOutputFormat) {
    gaps.push({
      field: 'outputFormat',
      severity: 'advisory',
      code: 'UNCLEAR_OUTPUT_FORMAT',
      message:
        'Output format is not specified; consider stating the expected deliverable structure (e.g., Markdown report, JSON payload, or checklist).',
    });
  }

  if (input.target === 'skill') {
    const triggers = (input.triggers ?? []).map((t) => t.trim()).filter(Boolean);
    if (triggers.length === 0) {
      gaps.push({
        field: 'triggers',
        severity: 'advisory',
        code: 'MISSING_TRIGGERS',
        message:
          'No explicit trigger phrases were provided; default trigger guidance will be derived from the intent.',
      });
    }
    if (explicitSteps.length === 0 && extractCandidateSteps(resolvedMaterials).length === 0) {
      gaps.push({
        field: 'steps',
        severity: 'advisory',
        code: 'IMPLICIT_STEPS',
        message:
          'No explicit procedural steps were found in inputs or materials; review the synthesized procedure before saving.',
      });
    }
  } else if (input.target === 'workflow') {
    if (input.workflowArgs && input.workflowArgs.length > 0) {
      const seen = new Set<string>();
      for (const arg of input.workflowArgs) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(arg.key) || seen.has(arg.key)) {
          gaps.push({
            field: 'workflowArgs',
            severity: 'blocking',
            code: 'INVALID_WORKFLOW_ARGS',
            message: `Invalid or duplicate workflow arg key "${arg.key}".`,
          });
        }
        seen.add(arg.key);
      }
    } else if (PARAM_HINT_RE.test(intent)) {
      gaps.push({
        field: 'workflowArgs',
        severity: 'advisory',
        code: 'NO_WORKFLOW_ARGS',
        message:
          'Intent references a parameterized scope, but no explicit workflowArgs were defined; a default "scope" arg will be included.',
      });
    }

    if (input.workflowPhases && input.workflowPhases.length > 0) {
      const candidateDesign = {
        phases: input.workflowPhases.map((phase) => ({
          title: phase.title,
          steps: phase.steps.map((step) => ({
            label: step.label,
            agentType: step.agentType ?? '',
            prompt: step.prompt,
          })),
        })),
      };
      if (!parseWorkflowDesign(candidateDesign)) {
        gaps.push({
          field: 'workflowPhases',
          severity: 'blocking',
          code: 'INVALID_WORKFLOW_DESIGN',
          message:
            'workflowPhases must contain valid non-empty phases and steps (max 32 steps total).',
        });
      }
    }
  } else if (input.target === 'schedule') {
    const sched = input.schedule;
    const hasCron = Boolean(sched?.cron?.trim());
    const hasInterval = Boolean(sched?.interval?.trim());
    const hasAt = Boolean(sched?.at?.trim());

    if (!hasCron && !hasInterval && !hasAt) {
      gaps.push({
        field: 'schedule',
        severity: 'blocking',
        code: 'MISSING_SCHEDULE_TIMING',
        message:
          'Schedule target requires timing: provide schedule.cron (5-field cron), schedule.interval, or schedule.at (ISO timestamp).',
      });
    } else {
      if (hasCron && !isValidCronExpression(sched!.cron!)) {
        gaps.push({
          field: 'schedule.cron',
          severity: 'blocking',
          code: 'INVALID_CRON_EXPRESSION',
          message: `Invalid 5-field cron expression: "${sched!.cron}".`,
        });
      }
      if (hasInterval && !isValidInterval(sched!.interval!.trim())) {
        gaps.push({
          field: 'schedule.interval',
          severity: 'blocking',
          code: 'INVALID_SCHEDULE_INTERVAL',
          message: `Unrecognized schedule interval "${sched!.interval}". Use e.g. "hourly", "daily 09:00", "weekdays 18:30", or "every 30m".`,
        });
      }
      if (hasAt && Number.isNaN(Date.parse(sched!.at!))) {
        gaps.push({
          field: 'schedule.at',
          severity: 'blocking',
          code: 'INVALID_SCHEDULE_AT',
          message: `Invalid ISO timestamp for schedule.at: "${sched!.at}".`,
        });
      }
    }

    if (!sched?.target?.trim()) {
      gaps.push({
        field: 'schedule.target',
        severity: 'advisory',
        code: 'MISSING_SCHEDULE_TARGET',
        message: 'No schedule target specified; defaulting to "secretary".',
      });
    }
  }

  return gaps;
}

function deriveSteps(
  input: DistillAssetInput,
  resolved: readonly (DistillMaterial & { content: string })[]
): string[] {
  const explicit = (input.steps ?? []).map((s) => s.trim()).filter(Boolean);
  if (explicit.length > 0) return explicit;
  const extracted = extractCandidateSteps(resolved);
  if (extracted.length > 0) return extracted;
  const sourceList = resolved.map((m) => m.source).join(', ');
  return [
    `Inspect the referenced context (${sourceList}) and verify current workspace state.`,
    `Execute the core objective: ${oneLine(input.intent, 200)}`,
    'Verify results against acceptance expectations and report concise evidence.',
  ];
}

function buildSkillArtifact(
  input: DistillAssetInput,
  resolved: readonly (DistillMaterial & { content: string })[],
  provenance: DistillProvenance[],
  gaps: DistillGap[]
): DistilledSkillArtifact {
  const slug = resolveAssetSlug(input.name);
  const displayName = input.name.trim();
  const description = oneLine(input.description?.trim() || input.intent, 240);
  const triggers =
    (input.triggers ?? []).map((t) => t.trim()).filter(Boolean).length > 0
      ? (input.triggers ?? []).map((t) => t.trim()).filter(Boolean)
      : [`When the user asks to: ${oneLine(input.intent, 140)}`];
  const steps = deriveSteps(input, resolved);
  const constraints = [
    ...(input.constraints ?? []).map((c) => c.trim()).filter(Boolean),
    ...resolved
      .filter((m) => m.kind === 'rule')
      .map((m) => `Follow rule from ${m.source}: ${oneLine(m.content, 180)}`),
  ];

  const frontmatter = {
    name: slug,
    description,
    triggers,
    sources: provenance.map((p) => ({
      kind: p.kind,
      source: p.source,
      digest: p.digest,
    })),
  };

  const yamlBlock = stringifyYaml(frontmatter).trimEnd();
  const bodyLines: string[] = [
    `# ${displayName}`,
    '',
    description,
    '',
    '## When to Use',
    '',
    ...triggers.map((trigger) => `- ${trigger}`),
    '',
    '## Inputs & Context',
    '',
    ...resolved.map(
      (mat) =>
        `- **${mat.kind}** (\`${mat.source}\`${mat.title ? ` — ${mat.title}` : ''}): ${oneLine(mat.content, 160)}`
    ),
    '',
    '## Procedure',
    '',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    '## Expected Output',
    '',
    input.outputFormat?.trim() ||
      'Provide a concise structured summary citing changed files, verification commands, and any open issues.',
  ];

  if (constraints.length > 0) {
    bodyLines.push('', '## Constraints & Guardrails', '', ...constraints.map((c) => `- ${c}`));
  }

  bodyLines.push(
    '',
    '## Provenance',
    '',
    ...provenance.map(
      (item) =>
        `- \`${item.kind}\` \`${item.source}\` (${item.lineCount} lines, sha256:${item.digest})`
    ),
    ''
  );

  const markdown = `---\n${yamlBlock}\n---\n\n${bodyLines.join('\n')}`;

  // Sanity-check YAML frontmatter round-trip
  const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!fmMatch) {
    throw new AssetDistillerError('INVALID_INPUT', 'Failed to serialize skill frontmatter');
  }
  const parsedFm = parseYaml(fmMatch[1]) as Record<string, unknown>;
  if (parsedFm?.name !== slug) {
    throw new AssetDistillerError('INVALID_INPUT', 'Skill frontmatter validation failed');
  }

  const readyToSave = !gaps.some((gap) => gap.severity === 'blocking');
  return {
    target: 'skill',
    slug,
    name: displayName,
    description,
    triggers,
    steps,
    markdown,
    provenance,
    gaps,
    readyToSave,
  };
}

function buildWorkflowArtifact(
  input: DistillAssetInput,
  resolved: readonly (DistillMaterial & { content: string })[],
  provenance: DistillProvenance[],
  gaps: DistillGap[]
): DistilledWorkflowArtifact {
  const id = resolveAssetSlug(input.name);
  if (!isWorkflowPresetId(id)) {
    throw new AssetDistillerError('INVALID_SLUG', `Workflow preset id "${id}" is invalid`);
  }
  const name = sanitizeCommentText(oneLine(input.name, 80));
  const description = sanitizeCommentText(oneLine(input.description?.trim() || input.intent, 240));
  const args: WorkflowPresetArg[] =
    input.workflowArgs && input.workflowArgs.length > 0
      ? input.workflowArgs.map((arg) => ({
          key: arg.key,
          label: sanitizeCommentText(oneLine(arg.label || arg.key, 80)),
          ...(arg.default !== undefined ? { default: sanitizeCommentText(arg.default) } : {}),
          ...(arg.required ? { required: true } : {}),
        }))
      : [
          {
            key: 'scope',
            label: 'Target scope',
            default: 'the current workspace',
          },
        ];

  const sourceContext = sanitizeCommentText(
    resolved.map((mat) => `[${mat.kind}:${mat.source}] ${oneLine(mat.content, 240)}`).join('\n')
  );

  let phases: WorkflowDesignPhase[];
  if (input.workflowPhases && input.workflowPhases.length > 0) {
    phases = input.workflowPhases.map((phase) => ({
      title: sanitizeCommentText(oneLine(phase.title, 80)),
      steps: phase.steps.map(
        (step): WorkflowDesignStep => ({
          label: sanitizeCommentText(oneLine(step.label, 80)),
          agentType: (step.agentType ?? '').trim(),
          prompt: sanitizeCommentText(step.prompt.trim()),
        })
      ),
    }));
  } else {
    const steps = deriveSteps(input, resolved);
    const firstArgKey = args[0]?.key ?? 'scope';
    phases = [
      {
        title: 'Execute',
        steps: [
          {
            label: 'analyze',
            agentType: 'scout',
            prompt: sanitizeCommentText(
              `Goal: ${oneLine(input.intent, 400)}\nScope: {{args.${firstArgKey}}}\n` +
                `Reference context:\n${sourceContext}\n\n` +
                `Gather findings and verify preconditions without modifying files.`
            ),
          },
        ],
      },
      {
        title: 'Synthesize',
        steps: [
          {
            label: 'deliver',
            agentType: '',
            prompt: sanitizeCommentText(
              `Goal: ${oneLine(input.intent, 400)}\nScope: {{args.${firstArgKey}}}\n` +
                `Prior phase output:\n{{prev}}\n\n` +
                `Follow these steps:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n` +
                (input.outputFormat ? `\nOutput format: ${input.outputFormat}` : '')
            ),
          },
        ],
      },
    ];
  }

  const design: WorkflowDesign = { phases };
  const parsedDraft = parseWorkflowPresetDraft({
    name,
    description,
    args,
    design,
    script: generateWorkflowScript(design),
  });

  if (!parsedDraft) {
    throw new AssetDistillerError(
      'BLOCKING_GAPS',
      'Distilled workflow preset failed EnsoCode workflow schema validation'
    );
  }

  const serialized = serializeWorkflowPreset(parsedDraft);
  if (!parseWorkflowPreset(id, 'project', serialized)) {
    throw new AssetDistillerError(
      'BLOCKING_GAPS',
      'Serialized workflow preset could not be parsed back by workflowPresets'
    );
  }

  const readyToSave = !gaps.some((gap) => gap.severity === 'blocking');
  return {
    target: 'workflow',
    id,
    draft: parsedDraft,
    serialized,
    provenance,
    gaps,
    readyToSave,
  };
}

function buildScheduleArtifact(
  input: DistillAssetInput,
  resolved: readonly (DistillMaterial & { content: string })[],
  provenance: DistillProvenance[],
  gaps: DistillGap[]
): DistilledScheduleArtifact {
  const id = resolveAssetSlug(input.name);
  const name = oneLine(input.name, 120);
  const description = oneLine(input.description?.trim() || input.intent, 240);
  const steps = deriveSteps(input, resolved);
  const sched = input.schedule;

  const rawCron = sched?.cron?.trim() || undefined;
  const rawInterval = sched?.interval?.trim() || undefined;
  const rawAt = sched?.at?.trim() || undefined;
  const derivedCron = !rawCron && rawInterval ? normalizeIntervalToCron(rawInterval) : undefined;
  const cron = rawCron ?? derivedCron;
  const target = sched?.target?.trim() || 'secretary';
  const timezone = sched?.timezone?.trim() || undefined;

  const promptParts = [
    `Objective: ${input.intent.trim()}`,
    '',
    'Steps:',
    ...steps.map((step, i) => `${i + 1}. ${step}`),
    '',
    'Reference sources:',
    ...resolved.map((mat) => `- [${mat.kind}] ${mat.source}: ${oneLine(mat.content, 160)}`),
  ];
  if (input.outputFormat?.trim()) {
    promptParts.push('', `Output format: ${input.outputFormat.trim()}`);
  }
  const prompt = promptParts.join('\n').slice(0, 4000);

  const draft: DistilledScheduleDraft = {
    id,
    name,
    description,
    ...(cron ? { cron } : {}),
    ...(rawInterval ? { interval: rawInterval } : {}),
    ...(rawAt ? { at: rawAt } : {}),
    ...(timezone ? { timezone } : {}),
    prompt,
    target,
    enabled: false,
    provenance,
  };

  const readyToSave = !gaps.some((gap) => gap.severity === 'blocking');
  return {
    target: 'schedule',
    id,
    draft,
    provenance,
    gaps,
    readyToSave,
  };
}

export function distillAsset(input: DistillAssetInput): DistilledAsset {
  if (!input || typeof input !== 'object') {
    throw new AssetDistillerError('INVALID_INPUT', 'Distill input must be an object');
  }
  if (input.target !== 'skill' && input.target !== 'workflow' && input.target !== 'schedule') {
    throw new AssetDistillerError(
      'INVALID_INPUT',
      `Unsupported asset target "${String(input.target)}". Expected skill, workflow, or schedule.`
    );
  }

  const { resolved, provenance } = validateMaterials(input.materials);
  const gaps = detectDistillGaps(input, resolved);

  // For blocking name/traversal errors, surface immediately if slug cannot be derived
  const nameGap = gaps.find((gap) => gap.field === 'name' && gap.severity === 'blocking');
  if (nameGap) {
    throw new AssetDistillerError(
      nameGap.code === 'PATH_TRAVERSAL' ? 'PATH_TRAVERSAL' : 'INVALID_SLUG',
      nameGap.message
    );
  }

  if (input.target === 'skill') return buildSkillArtifact(input, resolved, provenance, gaps);
  if (input.target === 'workflow') return buildWorkflowArtifact(input, resolved, provenance, gaps);
  return buildScheduleArtifact(input, resolved, provenance, gaps);
}

function ensureSafeChildPath(
  rootDir: string,
  relativeChild: string,
  options: SaveAssetOptions
): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativeChild);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AssetDistillerError(
      'PATH_TRAVERSAL',
      `Target path "${relativeChild}" escapes root "${resolvedRoot}"`
    );
  }
  // Reject symlink escape if target or immediate directory already exists
  let cursor = resolvedTarget;
  while (cursor !== resolvedRoot && cursor !== path.dirname(cursor)) {
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new AssetDistillerError(
        'PATH_TRAVERSAL',
        `Refusing to write through symbolic link: ${cursor}`
      );
    }
    cursor = path.dirname(cursor);
  }
  // .agents / .enso 可能是仓库里带来的链接；个人目录是用户自己摆的，链到哪里都算数
  const workspace = !options.rootDir && options.scope !== 'personal' && options.workspaceDir;
  if (workspace && !resolvesInside(workspace, resolvedTarget)) {
    throw new AssetDistillerError(
      'PATH_TRAVERSAL',
      `Refusing to write outside the workspace: ${resolvedRoot}`
    );
  }
  return resolvedTarget;
}

function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw new AssetDistillerError(
      'WRITE_FAILED',
      error instanceof Error ? error.message : String(error)
    );
  }
}

function resolveTargetRoot(
  kind: 'skills' | 'workflows' | 'schedules',
  options: SaveAssetOptions
): string {
  if (options.rootDir) return path.resolve(options.rootDir);
  const scope = options.scope ?? 'workspace';
  if (kind === 'schedules') {
    const base = scope === 'personal' ? (options.homeDir ?? os.homedir()) : options.workspaceDir;
    if (!base) {
      throw new AssetDistillerError(
        'INVALID_INPUT',
        'workspaceDir or rootDir is required to save schedule drafts'
      );
    }
    return path.resolve(base, '.enso', 'schedules');
  }
  if (scope === 'personal') {
    return path.resolve(options.homeDir ?? os.homedir(), '.agents', kind);
  }
  if (!options.workspaceDir) {
    throw new AssetDistillerError(
      'INVALID_INPUT',
      `workspaceDir is required when saving ${kind} with scope="workspace"`
    );
  }
  return path.resolve(options.workspaceDir, '.agents', kind);
}

function assertReadyToSave(asset: DistilledAsset): void {
  const blocking = asset.gaps.filter((gap) => gap.severity === 'blocking');
  if (blocking.length > 0) {
    throw new AssetDistillerError(
      'BLOCKING_GAPS',
      `Cannot save ${asset.target} due to blocking gaps: ${blocking.map((g) => g.message).join(' ')}`,
      { gaps: blocking }
    );
  }
}

export function saveDistilledSkill(
  artifact: DistilledSkillArtifact,
  options: SaveAssetOptions
): SaveAssetResult {
  assertReadyToSave(artifact);
  if (!isSafeAssetSlug(artifact.slug)) {
    throw new AssetDistillerError('PATH_TRAVERSAL', `Unsafe skill slug "${artifact.slug}"`);
  }
  const rootDir = resolveTargetRoot('skills', options);
  const skillFile = ensureSafeChildPath(rootDir, path.join(artifact.slug, 'SKILL.md'), options);
  const existed = fs.existsSync(skillFile);
  if (existed && options.overwrite !== true) {
    throw new AssetDistillerError(
      'ALREADY_EXISTS',
      `Skill "${artifact.slug}" already exists at ${skillFile} (pass overwrite: true to replace)`,
      { filePath: skillFile, slug: artifact.slug }
    );
  }
  atomicWrite(skillFile, artifact.markdown);
  return { target: 'skill', id: artifact.slug, filePath: skillFile, overwritten: existed };
}

export function saveDistilledWorkflow(
  artifact: DistilledWorkflowArtifact,
  options: SaveAssetOptions
): SaveAssetResult {
  assertReadyToSave(artifact);
  if (!isWorkflowPresetId(artifact.id)) {
    throw new AssetDistillerError('PATH_TRAVERSAL', `Unsafe workflow id "${artifact.id}"`);
  }
  const rootDir = resolveTargetRoot('workflows', options);
  const targetFile = ensureSafeChildPath(rootDir, `${artifact.id}.js`, options);
  const existed = fs.existsSync(targetFile);
  const result = saveWorkflowPresetFile(rootDir, artifact.id, artifact.draft, {
    overwrite: options.overwrite === true,
    source: options.scope === 'personal' ? 'global' : 'project',
  });
  if (!result.ok) {
    throw new AssetDistillerError(
      existed && options.overwrite !== true ? 'ALREADY_EXISTS' : 'WRITE_FAILED',
      result.error,
      { filePath: targetFile, id: artifact.id }
    );
  }
  return { target: 'workflow', id: result.id, filePath: targetFile, overwritten: existed };
}

export function saveDistilledScheduleDraft(
  artifact: DistilledScheduleArtifact,
  options: SaveAssetOptions
): SaveAssetResult {
  assertReadyToSave(artifact);
  if (!isSafeAssetSlug(artifact.id)) {
    throw new AssetDistillerError('PATH_TRAVERSAL', `Unsafe schedule id "${artifact.id}"`);
  }
  const rootDir = resolveTargetRoot('schedules', options);
  const targetFile = ensureSafeChildPath(rootDir, `${artifact.id}.json`, options);
  const existed = fs.existsSync(targetFile);
  if (existed && options.overwrite !== true) {
    throw new AssetDistillerError(
      'ALREADY_EXISTS',
      `Schedule draft "${artifact.id}" already exists at ${targetFile} (pass overwrite: true to replace)`,
      { filePath: targetFile, id: artifact.id }
    );
  }
  atomicWrite(targetFile, `${JSON.stringify(artifact.draft, null, 2)}\n`);
  return { target: 'schedule', id: artifact.id, filePath: targetFile, overwritten: existed };
}

export function saveDistilledAsset(
  asset: DistilledAsset,
  options: SaveAssetOptions
): SaveAssetResult {
  if (asset.target === 'skill') return saveDistilledSkill(asset, options);
  if (asset.target === 'workflow') return saveDistilledWorkflow(asset, options);
  return saveDistilledScheduleDraft(asset, options);
}
