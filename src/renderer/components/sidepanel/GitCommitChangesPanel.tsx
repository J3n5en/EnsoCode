import type { GitHistoryEntry, GitRequest } from '@shared/types/git';
import { ArrowLeft } from 'lucide-react';
import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';
import { GitDiffPreview } from './GitDiffPreview';
import { GitFileList, GitFileViewToggle } from './GitFileList';
import { GitFileRow } from './GitFileRow';
import { GitPanelLayout } from './GitPanelLayout';
import { useCommitData } from './useCommitData';

/**
 * Changes 面板的 commit 模式：显示选中提交的改动文件与所选文件的 diff。
 * 与 History 共用同一份选中态（提交 + 文件），顶部留一条明确的「回到工作区」。
 */
export function GitCommitChangesPanel({
  request,
  commit,
  path,
  onSelectPath,
  onExit,
  tree,
  onToggleTree,
}: {
  request: GitRequest;
  commit: GitHistoryEntry;
  path: string | null;
  onSelectPath: (path: string | null) => void;
  onExit: () => void;
  tree: boolean;
  onToggleTree: () => void;
}) {
  const { t } = useI18n();
  const { files, filesLoading, filesError, diff, diffLoading } = useCommitData(
    request,
    commit.hash,
    path
  );

  // 刚进来还没有选中文件时直接看第一个改动文件，免得「看这个提交改了什么」还要多点一下
  useEffect(() => {
    if (path !== null || filesLoading || files.length === 0) return;
    onSelectPath(files[0].path);
  }, [path, filesLoading, files, onSelectPath]);

  return (
    <GitPanelLayout
      title={t('Changed files')}
      hasSelection={path !== null}
      actions={<GitFileViewToggle tree={tree} onToggle={onToggleTree} />}
      navigation={
        <>
          <div
            className="flex shrink-0 items-center gap-1 border-b px-2 pb-1.5"
            data-git-commit-diff={commit.hash}
          >
            <Button
              variant="ghost"
              size="xs"
              className="shrink-0"
              aria-label={t('Back to working tree')}
              title={t('Back to working tree')}
              data-git-back-to-working-tree=""
              onClick={onExit}
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              {t('Working tree')}
            </Button>
            <span
              className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
              title={`${commit.subject} · ${commit.hash}`}
            >
              <span className="font-mono">{commit.hash.slice(0, 7)}</span> · {commit.subject}
            </span>
          </div>
          <div className="relative min-h-0 flex-1 overflow-y-auto px-1 pb-1">
            {filesLoading ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">{t('Loading...')}</p>
            ) : filesError ? (
              <p role="alert" className="px-2 py-3 text-xs text-destructive">
                {t(filesError)}
              </p>
            ) : files.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                {t('No file changes in this commit.')}
              </p>
            ) : (
              <GitFileList key={commit.hash} files={files} tree={tree}>
                {(file) => (
                  <GitFileRow
                    file={file}
                    showDirectory={!tree}
                    selected={path === file.path}
                    onSelect={() => onSelectPath(file.path)}
                  />
                )}
              </GitFileList>
            )}
          </div>
        </>
      }
    >
      {path && (
        <div
          className="shrink-0 truncate border-b px-3 py-1 text-[11px] text-muted-foreground"
          title={`${commit.subject} · ${path}`}
        >
          {commit.hash.slice(0, 7)} · {path}
        </div>
      )}
      <GitDiffPreview result={diff} loading={path !== null && diffLoading} />
    </GitPanelLayout>
  );
}
