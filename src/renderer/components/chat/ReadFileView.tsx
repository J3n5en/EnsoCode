import { File } from '@pierre/diffs/react';
import { stripHashlineRead } from '@shared/hashlineRead';
import { useEffect, useMemo, useState } from 'react';
import { useCodeHighlightOptions } from '@/hooks/useColorScheme';
import { useI18n } from '@/i18n';
import { CODE_THEME, ensureHighlighter } from './codeHighlighter';

const FILE_OPTIONS = {
  theme: CODE_THEME,
  disableFileHeader: true,
  overflow: 'wrap',
  preferredHighlighter: 'shiki-js',
} as const;

/** read 工具输出：按文件名推断语言做语法高亮 + 行号渲染；Hashline 头/gutter 只在展开时剥，不进 buildTimeline 热路径 */
export function ReadFileView({ path, contents }: { path: string; contents: string }) {
  const { t } = useI18n();
  const [ready, setReady] = useState(false);
  const options = useCodeHighlightOptions(FILE_OPTIONS);
  useEffect(() => {
    let alive = true;
    ensureHighlighter().then(() => {
      if (alive) setReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  const displayName = path.split('/').pop() || 'file';
  const file = useMemo(() => {
    // 剥离尾部行范围标注（如 "ToolCallCard.tsx (1-40)" / "foo.ts:10-20"），确保按真实扩展名触发语法高亮
    const cleanName = displayName.replace(/\s*\([^)]*\)\s*$/u, '').replace(/:\d+(?:-\d+)?$/u, '');
    return { name: cleanName || 'file', contents: stripHashlineRead(contents) };
  }, [displayName, contents]);

  const lineCount = useMemo(() => {
    if (!file.contents) return 0;
    return file.contents.split('\n').length;
  }, [file.contents]);

  if (!ready) {
    return (
      <div className="border-t border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        {t('Loading...')}
      </div>
    );
  }
  return (
    <div className="border-t border-border/50 bg-muted/15">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate font-mono text-foreground/85" title={path}>
          {displayName}
        </span>
        <span className="shrink-0 tabular-nums">{lineCount}L</span>
      </div>
      <File file={file} disableWorkerPool options={options} />
    </div>
  );
}
