// verify-remote-screen-lock-view.mjs 的电脑设置页：真的 DevicesSettings 和设置 store。
import './settingsApi';
import { DEFAULT_ACCENT_COLOR } from '@shared/accentColor';
import { BUILTIN_THEMES } from '@shared/theme/builtinThemes';
import { themeTokensCss } from '@shared/theme/tokensCss';
import { createRoot } from 'react-dom/client';
import { DevicesSettings } from '@/components/settings/DevicesSettings';
import { useSettingsStore } from '@/stores/settings';

useSettingsStore.setState({
  remoteScreenEnabled: true,
  language: 'zh',
  ...(location.search.endsWith('outdated')
    ? { remoteScreenLockView: true, remoteScreenLockInput: true }
    : {}),
});
const style = document.createElement('style');
style.textContent = themeTokensCss(BUILTIN_THEMES[0], DEFAULT_ACCENT_COLOR);
document.head.append(style);
createRoot(document.getElementById('root') as HTMLElement).render(<DevicesSettings />);
