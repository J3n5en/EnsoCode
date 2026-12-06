import { focusDraftAtEnd, prefillDraft } from '@/plugins/draftBridge';
import { closeSettings } from '@/stores/appView';
import { showLocalCodeView } from '@/stores/bots/mode';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';

/** 英文文案即 i18n key。中文见 zhTranslations。末尾留空，光标停在这里接着写。 */
export const PLUGIN_CREATE_PROMPT_KEY = 'Create a new EnsoCode plugin that ';

/**
 * 与工具栏「新对话」同一规则：当前会话的项目优先，否则设置里的第一个项目。
 * 没有项目时返回 undefined（临时会话不算，工具栏新对话同样不会落到它上面）。
 */
export function pluginCreateProjectId(
  activeProjectId: string | undefined,
  fallbackProjectId: string | undefined
): string | undefined {
  return activeProjectId ?? fallbackProjectId;
}

function focusComposerWhenVisible(sessionId: string): void {
  const raf = globalThis.requestAnimationFrame;
  if (!raf) {
    focusDraftAtEnd(sessionId);
    return;
  }
  // 设置页盖住工作区时工作区是 inert，当场 focus 不会留下光标。等关掉设置再放一次。
  raf(() => {
    raf(() => focusDraftAtEnd(sessionId));
  });
}

/** 新建会话并只预填开场白，不发送。没有项目或创建失败时什么都不做。 */
export async function openNewPluginConversation(prompt: string): Promise<boolean> {
  const sessions = useSessionsStore.getState();
  const active = sessions.activeId ? sessions.conversations[sessions.activeId] : undefined;
  const projectId = pluginCreateProjectId(
    active?.projectId,
    useSettingsStore.getState().projects[0]?.id
  );
  if (!projectId) return false;
  const id = await sessions.newConversation(projectId);
  if (!id) return false;
  prefillDraft(id, prompt);
  showLocalCodeView();
  closeSettings();
  focusComposerWhenVisible(id);
  return true;
}
