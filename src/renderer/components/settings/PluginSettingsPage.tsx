import { PluginFrame } from '@/plugins/PluginView';
import type { PluginSettingsPageRef } from '@/plugins/settingsPages';
import { SettingsPage, SettingsSection } from './kit';
import { ExtensionPluginConfigForm } from './PluginsSettings';

/** 插件设置页：上方是清单 configuration 生成的表单，下方是插件自己的页面（侧栏页面同款沙箱） */
export function PluginSettingsPage({ page }: { page: PluginSettingsPageRef }) {
  return (
    <SettingsPage
      title={page.title}
      description={page.pluginName !== page.title ? page.pluginName : undefined}
    >
      {page.configurable && (
        <SettingsSection>
          <div className="px-4 py-3">
            <ExtensionPluginConfigForm key={page.pluginId} pluginId={page.pluginId} />
          </div>
        </SettingsSection>
      )}
      <SettingsSection>
        <div data-enso="plugin-settings-page-view" className="h-[min(720px,75vh)]">
          <PluginFrame
            key={page.pluginId}
            pluginId={page.pluginId}
            entry={page.entry}
            title={page.title}
            sessionId={null}
          />
        </div>
      </SettingsSection>
    </SettingsPage>
  );
}
