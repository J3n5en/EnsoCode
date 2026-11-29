import type { SecretaryProposal, SecretaryToolDraft } from '../types/secretary';
import { renderSecretaryToolFile, secretaryToolScriptFile } from './customTools';
import { renderSecretarySkillFile } from './skillFile';

type SkillProposal = Extract<SecretaryProposal, { kind: 'skill' }>;
type ToolProposal = Extract<SecretaryProposal, { kind: 'tool' }>;

/** 同名更新卡上的一份文件改动：旧文本取自提案创建时盘上的版本，按写盘格式渲染 */
export interface ProposalDiffFile {
  path: string;
  oldText: string;
  newText: string;
}

/**
 * 更新提案会改动的文件，只列真有变化的；新建提案没有旧版本，返回 null。
 * skill 是整份 SKILL.md；工具是 tool.json（描述、runtime、参数 schema 等）加脚本。
 */
export function proposalDiffFiles(
  proposal: SkillProposal | ToolProposal
): ProposalDiffFile[] | null {
  if (!proposal.previous) return null;
  const files: ProposalDiffFile[] =
    proposal.kind === 'skill'
      ? [
          {
            path: `${proposal.draft.name}/SKILL.md`,
            oldText: renderSecretarySkillFile({ name: proposal.draft.name, ...proposal.previous }),
            newText: renderSecretarySkillFile(proposal.draft),
          },
        ]
      : toolFiles(proposal.previous, proposal.draft);
  return files.filter((file) => file.oldText !== file.newText);
}

function toolFiles(previous: SecretaryToolDraft, draft: SecretaryToolDraft): ProposalDiffFile[] {
  const oldScript = secretaryToolScriptFile(previous.runtime);
  const newScript = secretaryToolScriptFile(draft.runtime);
  return [
    {
      path: `${draft.name}/tool.json`,
      oldText: renderSecretaryToolFile(previous),
      newText: renderSecretaryToolFile(draft),
    },
    {
      path:
        oldScript === newScript
          ? `${draft.name}/${newScript}`
          : `${draft.name}/${oldScript} → ${newScript}`,
      oldText: previous.code,
      newText: draft.code,
    },
  ];
}

export const STALE_PROPOSAL_ERROR = '现有版本在提案之后已被改动，请重新提案';

/** 确认时盘上的版本是否还是提案创建时的那份：不是就说明别处改过，卡片上的 diff 已经过期 */
export function sameSkillVersion(
  current: { description: string; body: string } | null,
  base: { description: string; body: string } | undefined
): boolean {
  if (!current || !base) return !current && !base;
  return current.description === base.description && current.body === base.body;
}

export function sameToolVersion(
  current: SecretaryToolDraft | null,
  base: SecretaryToolDraft | undefined
): boolean {
  if (!current || !base) return !current && !base;
  return (
    current.code === base.code && renderSecretaryToolFile(current) === renderSecretaryToolFile(base)
  );
}
