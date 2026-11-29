import { proposalDiffFiles } from '@shared/secretary/proposalDiff';
import type { SecretaryProposal } from '@shared/types/secretary';
import { useMemo } from 'react';
import { useI18n } from '@/i18n';
import { diffCacheKey } from '@/lib/diffCacheKey';
import { cn } from '@/lib/utils';
import { EditDiff } from '../chat/EditDiff';

/**
 * 同名更新卡的改动：和 edit 工具同一个 diff 组件，旧文本是提案创建时盘上的版本。
 * 单独成块按需加载：diff 高亮与 SKILL.md 的 YAML 渲染都不进卡片的首屏包。
 */
export function ProposalDiff({
  proposal,
}: {
  proposal: Extract<SecretaryProposal, { kind: 'skill' | 'tool' }>;
}) {
  const { t } = useI18n();
  const files = useMemo(() => proposalDiffFiles(proposal) ?? [], [proposal]);
  if (files.length === 0) {
    return (
      <div className="border-t border-border/60 px-2 py-1.5 text-[11px] text-muted-foreground">
        {t('Same as the current version')}
      </div>
    );
  }
  return (
    <div className="max-h-[28rem] overflow-auto border-t border-border/60">
      {files.map((file, index) => (
        <div key={diffCacheKey(file.path, file.oldText, file.newText)}>
          <div
            className={cn(
              'flex items-center gap-2 border-border/60 px-3 py-1 font-mono text-[10px] text-muted-foreground',
              index > 0 && 'border-t'
            )}
          >
            <span className="min-w-0 flex-1 truncate" title={file.path}>
              {file.path}
            </span>
          </div>
          <EditDiff path={file.path} blocks={[file]} snapshot={file} />
        </div>
      ))}
    </div>
  );
}
