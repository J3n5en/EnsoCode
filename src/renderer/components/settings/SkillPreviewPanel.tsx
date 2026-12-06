import { X } from 'lucide-react';
import { Markdown } from '@/components/chat/Markdown';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';

/**
 * 只读预览一个技能的 SKILL.md。渲染走会话里同一个 Markdown 组件，
 * 代码块、表格与 HTML 的 sanitize 策略跟聊天正文完全一致，不另开一套。
 *
 * 版式照搬设置页可展开行的子区（settings-sub-group）：设置页内容已经在主区那层卡片里，
 * 这里不再画边框，只留一条分隔线与浅底色。
 */
export function SkillPreviewPanel({ body, onClose }: { body: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div
      data-enso="skill-preview"
      data-slot="settings-sub-group"
      className="flex gap-3 border-t border-border/60 bg-muted/45 px-4 py-2.5 dark:bg-background/40"
    >
      <div className="min-w-0 flex-1">
        {body.trim() ? (
          <div className="max-h-96 overflow-auto text-[12.5px]">
            <Markdown text={body} />
          </div>
        ) : (
          <p className="text-[12px] text-muted-foreground">{t('This SKILL.md is empty')}</p>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={t('Close preview')}
        onClick={onClose}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
