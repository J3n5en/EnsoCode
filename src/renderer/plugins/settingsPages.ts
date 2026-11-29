import type { ExtensionPluginSummary } from '@shared/extensionPlugins/types';
import { useEffect, useState } from 'react';

/** 设置侧栏里一个插件设置页的入口 */
export interface PluginSettingsPageRef {
  pluginId: string;
  pluginName: string;
  /** 安装代号：换版、重装后变，打开中的页面按它重建，不留旧版本的 iframe */
  build: string;
  title: string;
  icon?: string;
  entry: string;
  /** 插件还声明了 configuration：页面上方先放自动生成的配置表单 */
  configurable: boolean;
}

/** 已启用且声明了 settingsPage 的插件，按插件列表顺序 */
export function pluginSettingsPages(list: ExtensionPluginSummary[]): PluginSettingsPageRef[] {
  return list.flatMap((plugin) => {
    const page = plugin.settingsPage;
    if (plugin.state !== 'enabled' || !page) return [];
    return [
      {
        pluginId: plugin.id,
        pluginName: plugin.name,
        build: plugin.build,
        title: page.title,
        ...(page.icon ? { icon: page.icon } : {}),
        entry: page.entry,
        configurable: plugin.configurable,
      },
    ];
  });
}

/** 设置页入口；插件停用、卸载后跟着消失 */
export function usePluginSettingsPages(): PluginSettingsPageRef[] {
  const [pages, setPages] = useState<PluginSettingsPageRef[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      window.electronAPI.extensionPlugins.list().then(
        (list) => alive && setPages(pluginSettingsPages(list)),
        () => alive && setPages([])
      );
    };
    load();
    const unsubscribe = window.electronAPI.extensionPlugins.onChanged(load);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);
  return pages;
}
