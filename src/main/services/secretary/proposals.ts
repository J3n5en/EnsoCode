import {
  pendingProposalMatch,
  pendingProposalNote,
  proposalSignature,
} from '@shared/secretary/policy';
import type { SecretaryDispatchFile, SecretaryProposal } from '@shared/types/secretary';

/** 手机端提案确认风险分级：remote 允许手机直接确认，desktop 必须在桌面应用内审阅确认 */
export type ProposalRemoteTier = 'remote' | 'desktop';

/** 修改权限范围或放宽确认底线的档案字段：必须回电脑确认 */
export const HIGH_RISK_PROFILE_FIELDS = [
  'takeoverScope',
  'visibleProjectIds',
  'cleanupSkipConfirm',
  'maxRunningDispatches',
  'trustedPluginIds',
  'trustedToolNames',
] as const;

export function proposalRemoteTier(proposal: SecretaryProposal): ProposalRemoteTier {
  if (proposal.kind === 'tool') return 'desktop';
  // 打开已有目录等于把这份内容交给秘书，和放宽可见项目一样必须回电脑确认
  if (proposal.kind === 'project' && proposal.draft.action === 'open') return 'desktop';
  if (proposal.kind === 'profile') {
    const draft = proposal.draft as Record<string, unknown>;
    if (HIGH_RISK_PROFILE_FIELDS.some((field) => field in draft && draft[field] !== undefined)) {
      return 'desktop';
    }
  }
  return 'remote';
}

/** 落一张卡的结果：复用还是新建，以及要不要提示同类卡还没处理 */
export interface SavedProposal {
  proposalId: string;
  /** 参数完全一致的那张卡已经在等：这次没有再新建 */
  reused: boolean;
  /** 同类但参数不同的卡还没处理完 */
  otherPendingId?: string;
  /** 给秘书看的一句话：卡已经在等，别再提一张 */
  note?: string;
}

/**
 * 把提案写进文件：同类同参的卡已经在等就复用，不再叠一张。
 * 只改传进来的 file；落盘与推送由调用方按 changed 决定。
 */
export function saveProposalRecord(
  file: SecretaryDispatchFile,
  proposal: SecretaryProposal
): { saved: SavedProposal; changed: boolean } {
  const match = pendingProposalMatch(file.proposals, proposal.secretaryConversationId, {
    kind: proposal.kind,
    signature: proposalSignature(proposal),
  });
  const note = pendingProposalNote(match);
  if (match.same)
    return {
      saved: { proposalId: match.same.id, reused: true, ...(note ? { note } : {}) },
      changed: false,
    };
  file.proposals[proposal.id] = proposal;
  return {
    saved: {
      proposalId: proposal.id,
      reused: false,
      ...(match.other ? { otherPendingId: match.other.id } : {}),
      ...(note ? { note } : {}),
    },
    changed: true,
  };
}
