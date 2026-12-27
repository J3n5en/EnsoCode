import { isRemoteScreenWindowUrl } from '@shared/nodeSettings';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { closeSettings, openSettings, useAppViewStore } from '@/stores/appView';
import App from './App';
import { useRestartOverlayStore } from './components/app/restartOverlayStore';
import { DiffWorkerPool } from './components/chat/DiffWorkerPool';
import { syncOverlayGuard } from './lib/overlayGuard';
import { installScrollbarActivity } from './lib/scrollbars';
import { installThemeStateAttributes } from './lib/themeStateAttributes';
import { installThemeStyles } from './lib/themeStyles';
import { setPluginViews } from './plugins/viewBridge';
import { useBotsStore } from './stores/bots';
import { useRemoteNodesStore } from './stores/remoteNodes';
import { useSecretaryStore } from './stores/secretary';
import { useSessionRemindersStore } from './stores/sessionReminders';
import { useSessionsStore } from './stores/sessions';
import { useSettingsStore } from './stores/settings';
import { useSidePanelStore } from './stores/sidePanel';
import 'katex/dist/katex.min.css';
import './styles/globals.css';
import './styles/markdownMath.css';

installThemeStyles();
installThemeStateAttributes();
installScrollbarActivity();

// dev-only:e2e/调试可经 CDP 直达 store；性能基准用 VITE_ENSO_EXPOSE_STORES=1 构建的生产包同样暴露
if (import.meta.env.DEV || import.meta.env.VITE_ENSO_EXPOSE_STORES === '1') {
  (window as unknown as Record<string, unknown>).__stores = {
    sessions: useSessionsStore,
    settings: useSettingsStore,
    sidePanel: useSidePanelStore,
    remoteNodes: useRemoteNodesStore,
    bots: useBotsStore,
    restartOverlay: useRestartOverlayStore,
    secretary: useSecretaryStore,
    sessionReminders: useSessionRemindersStore,
    appView: useAppViewStore,
    settingsView: { open: openSettings, close: closeSettings },
  };
  // dev-only:CDP 验证脚本注入假插件视图（长菜单复现用）
  (window as unknown as Record<string, unknown>).__setPluginViews = setPluginViews;
}

// 新一代 renderer 起步即全量重推，清掉主进程里上一代留下的浮层闩锁
syncOverlayGuard();

// 独立控屏窗口复用节点主界面产物，只挂控屏视图：不再启动整个工作台。
// 惰性加载，控屏视图的重依赖不能因为入口分支被打进主 chunk。
const remoteScreenWindow = isRemoteScreenWindowUrl(location.href);
const RemoteScreenWindowRoot = React.lazy(() =>
  import('./components/remoteScreen/RemoteScreenWindowRoot').then((m) => ({
    default: m.RemoteScreenWindowRoot,
  }))
);

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    {remoteScreenWindow ? (
      <React.Suspense fallback={null}>
        <RemoteScreenWindowRoot />
      </React.Suspense>
    ) : (
      <DiffWorkerPool>
        <App />
      </DiffWorkerPool>
    )}
  </React.StrictMode>
);
