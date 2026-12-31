import { AppearanceSettings } from '@/components/settings/AppearanceSettings';
import { BuiltinToolsSettings } from '@/components/settings/BuiltinToolsSettings';
import { DevicesSettings } from '@/components/settings/DevicesSettings';
import { GeneralSettings } from '@/components/settings/GeneralSettings';
import { KeybindingsSettings } from '@/components/settings/KeybindingsSettings';
import { McpSettings } from '@/components/settings/McpSettings';
import { MemorySettings } from '@/components/settings/MemorySettings';
import { PresetsSettings } from '@/components/settings/PresetsSettings';
import { ProvidersSettings } from '@/components/settings/ProvidersSettings';
import { SecretarySettings } from '@/components/settings/SecretarySettings';
import { SettingsView } from '@/components/settings/SettingsView';
import { SkillsSettings } from '@/components/settings/SkillsSettings';
import { SubagentModelsSettings } from '@/components/settings/SubagentModelsSettings';
import { UsageSettings } from '@/components/settings/UsageSettings';
import { VirtualModelsSettings } from '@/components/settings/VirtualModelsSettings';
import { WorkflowsSettings } from '@/components/settings/WorkflowsSettings';
import type { StoryEntry } from '../types';

export const SETTINGS_PAGE_STORIES: readonly StoryEntry[] = [
  {
    id: 'settings-shell',
    title: 'SettingsView（完整设置页壳 + 左侧导航）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/SettingsView.tsx',
    description: '完整设置页面容器，可在右侧直接点击切换所有设置分区。',
    variants: [
      {
        id: 'settings-view-full',
        label: '整页设置容器（可交互切换导航）',
        render: () => (
          <div className="relative h-[640px] overflow-hidden rounded-lg border border-border bg-background">
            <SettingsView navWidth={220} open />
          </div>
        ),
      },
    ],
  },
  {
    id: 'settings-general-appearance',
    title: 'GeneralSettings & AppearanceSettings（通用与外观主题）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/GeneralSettings.tsx',
    description: '语言、更新通道、外观配色、字号与主题画廊设置页。',
    variants: [
      {
        id: 'settings-general',
        label: 'GeneralSettings（通用设置）',
        render: () => <GeneralSettings />,
      },
      {
        id: 'settings-appearance',
        label: 'AppearanceSettings（外观与主题画廊）',
        render: () => <AppearanceSettings />,
      },
    ],
  },
  {
    id: 'settings-providers-models',
    title: 'Providers / VirtualModels / SubagentModels（服务商与模型配置）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/ProvidersSettings.tsx',
    description: '模型服务商、虚拟模型路由与子代理模型池设置页。',
    variants: [
      {
        id: 'settings-providers',
        label: 'ProvidersSettings（模型服务商）',
        render: () => <ProvidersSettings />,
      },
      {
        id: 'settings-virtual-models',
        label: 'VirtualModelsSettings（虚拟模型）',
        render: () => <VirtualModelsSettings />,
      },
      {
        id: 'settings-subagent-models',
        label: 'SubagentModelsSettings（子代理模型）',
        render: () => <SubagentModelsSettings />,
      },
    ],
  },
  {
    id: 'settings-presets-tools',
    title: 'Presets / BuiltinTools / MCP / Skills（能力与扩展设置）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/PresetsSettings.tsx',
    description: '会话预设、内置工具开关、MCP 服务器与 Skills 管理页。',
    variants: [
      {
        id: 'settings-presets',
        label: 'PresetsSettings（预设管理）',
        render: () => <PresetsSettings />,
      },
      {
        id: 'settings-builtin-tools',
        label: 'BuiltinToolsSettings（内置工具）',
        render: () => <BuiltinToolsSettings />,
      },
      {
        id: 'settings-mcp',
        label: 'McpSettings（MCP 服务器）',
        render: () => <McpSettings />,
      },
      {
        id: 'settings-skills',
        label: 'SkillsSettings（Skills 技能）',
        render: () => <SkillsSettings />,
      },
    ],
  },
  {
    id: 'settings-memory-secretary',
    title: 'MemorySettings & SecretarySettings（记忆与秘书设置）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/MemorySettings.tsx',
    description: '长期记忆提取/蒸馏设置与秘书配置页。',
    variants: [
      {
        id: 'settings-memory',
        label: 'MemorySettings（记忆设置）',
        render: () => <MemorySettings />,
      },
      {
        id: 'settings-secretary',
        label: 'SecretarySettings（秘书设置）',
        render: () => <SecretarySettings />,
      },
    ],
  },
  {
    id: 'settings-usage-devices-misc',
    title: 'Usage / Devices / Keybindings / Workflows（用量、设备与快捷键）',
    category: 'settings-pages',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/settings/UsageSettings.tsx',
    description: '用量统计、多设备配对与控屏、快捷键绑定与工作流管理页。',
    variants: [
      {
        id: 'settings-usage',
        label: 'UsageSettings（用量统计）',
        render: () => <UsageSettings />,
      },
      {
        id: 'settings-devices',
        label: 'DevicesSettings（设备与远程控屏）',
        render: () => <DevicesSettings />,
      },
      {
        id: 'settings-keybindings',
        label: 'KeybindingsSettings（快捷键）',
        render: () => <KeybindingsSettings />,
      },
      {
        id: 'settings-workflows',
        label: 'WorkflowsSettings（工作流）',
        render: () => <WorkflowsSettings />,
      },
    ],
  },
];
