import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';

/** Main 侧打开失败的机器原因 → 中英可读文案 */
export function revealErrorDescription(error: string, t: (key: string) => string): string {
  switch (error) {
    case 'invalid-path':
      return t('The link is outside the current workspace.');
    case 'unsupported':
      return t('This link is not available on the local computer.');
    case 'unavailable':
      return t('The linked file or folder is unavailable.');
    case 'unsupported-viewer':
      return t('This file format cannot be previewed inside EnsoCode.');
    case 'too-large':
      return t('The image is too large to preview.');
    case 'invalid-application':
      return t('The selected application path is invalid.');
    case 'application-unavailable':
      return t('VS Code is unavailable. Install it or select another application.');
    case 'winc-not-found':
      return t(
        'Winc is unavailable. Install Winc and add winc to PATH, or set its executable path in Settings.'
      );
    case 'winc-not-executable':
      return t(
        'The Winc executable path is not executable. Check the Winc executable path in Settings.'
      );
    default:
      return error;
  }
}

/**
 * 聊天文件链接的失败提示：路径、涉及的项目都写清楚，不静默失败。
 */
export function useFileLinkFeedback() {
  const { t } = useI18n();
  const projects = useSettingsStore((state) => state.projects);
  const projectName = (projectId: string) => {
    const project = projects.find((item) => item.id === projectId);
    return project?.alias || project?.name || projectId;
  };
  const error = (description: string) =>
    addToast({ type: 'error', title: t('Could not open local file link'), description });
  return {
    projectName,
    failError: (code: string) => error(revealErrorDescription(code, t)),
    failNotFound: (path: string) =>
      error(t('{{path}} is not in this session workspace or any registered project', { path })),
    failAmbiguous: (projectIds: string[]) =>
      error(
        t('This path exists in more than one project: {{projects}}', {
          projects: projectIds.map(projectName).join(', '),
        })
      ),
    failNoSession: (projectId: string) =>
      error(
        t('Project {{project}} has no session to open this file in', {
          project: projectName(projectId),
        })
      ),
  };
}
