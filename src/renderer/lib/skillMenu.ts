import type { SkillDocumentError, SkillDocumentResult, SkillEntry } from '@shared/types';

/** Skills 列表右键动作；渲染层与菜单条目共用这一份 id */
export type SkillMenuActionId = 'copySlug' | 'copyPath' | 'preview' | 'reveal';

export interface SkillMenuItem {
  id: SkillMenuActionId;
  label: string;
}

/** 菜单只用得上 id 与标识名，内置技能条目同样满足 */
export type SkillMenuTarget = Pick<SkillEntry, 'id' | 'name'>;

export function skillMenuItems(input: {
  t: (key: string) => string;
  /** 平台化的「在文件管理器中显示」文案，与文件树右键同一份 */
  revealLabel: string;
  previewOpen: boolean;
}): SkillMenuItem[] {
  const { t } = input;
  return [
    { id: 'copySlug', label: t('Copy slug') },
    { id: 'copyPath', label: t('Copy Path') },
    { id: 'preview', label: t(input.previewOpen ? 'Hide preview' : 'Preview SKILL.md') },
    { id: 'reveal', label: input.revealLabel },
  ];
}

/** 动作结果：由组件翻成 toast 文案，纯逻辑只管发生了什么 */
export type SkillMenuNotice =
  | { kind: 'copied' }
  | { kind: 'copy-failed' }
  | { kind: 'document-error'; error: SkillDocumentError }
  | { kind: 'reveal-failed'; error: string };

export interface SkillMenuPorts {
  copy: (text: string) => Promise<boolean>;
  /** 读 SKILL.md；路径与正文都来自 Main，这里不做任何拼接 */
  readDocument: (id: string) => Promise<SkillDocumentResult>;
  reveal: (id: string, rel?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  notify: (notice: SkillMenuNotice) => void;
  openPreview: (target: SkillMenuTarget, body: string) => void;
}

export async function runSkillMenuAction(
  action: SkillMenuActionId,
  target: SkillMenuTarget,
  ports: SkillMenuPorts
): Promise<void> {
  switch (action) {
    case 'copySlug': {
      ports.notify((await ports.copy(target.name)) ? { kind: 'copied' } : { kind: 'copy-failed' });
      return;
    }
    case 'copyPath': {
      const document = await ports.readDocument(target.id);
      if (!document.ok) {
        ports.notify({ kind: 'document-error', error: document.error });
        return;
      }
      ports.notify(
        (await ports.copy(document.filePath)) ? { kind: 'copied' } : { kind: 'copy-failed' }
      );
      return;
    }
    case 'preview': {
      const document = await ports.readDocument(target.id);
      if (!document.ok) {
        ports.notify({ kind: 'document-error', error: document.error });
        return;
      }
      ports.openPreview(target, document.body);
      return;
    }
    case 'reveal': {
      const result = await ports.reveal(target.id);
      if (!result.ok) ports.notify({ kind: 'reveal-failed', error: result.error });
    }
  }
}

export function skillDocumentErrorText(
  error: SkillDocumentError,
  t: (key: string) => string
): string {
  switch (error) {
    case 'not-found':
      return t('This skill is no longer in the list');
    case 'missing':
      return t('This skill has no SKILL.md');
    case 'too-large':
      return t('SKILL.md is too large to show');
    default:
      return t('Could not read SKILL.md');
  }
}
