import { projectDisplayName, projectNameFromPath } from '@shared/projectName';

export interface MemorySpaceLabelSources {
  /** raw readSettingsState().projects */
  settingsProjects: unknown;
  registryProjects: readonly { projectId: string; canonicalPath: string; kind?: string }[];
  secretaryName(projectId: string): string | undefined;
  botName(botId: string): string | undefined;
  chatTitle(chatId: string): string | undefined;
}

interface SettingsProject {
  name: string;
  path: string;
  alias?: string;
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseSettingsProjects(raw: unknown): Map<string, SettingsProject> {
  const projects = new Map<string, SettingsProject>();
  if (!Array.isArray(raw)) return projects;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : '';
    const name = nonBlank(record.name);
    if (!id || !name) continue;
    projects.set(id, {
      name,
      path: typeof record.path === 'string' ? record.path : '',
      alias: typeof record.alias === 'string' ? record.alias : undefined,
    });
  }
  return projects;
}

function shown(label: string, spaceId: string): string {
  return label.trim() || spaceId;
}

export function createMemorySpaceLabeler(
  sources: MemorySpaceLabelSources
): (spaceId: string) => string {
  const settings = parseSettingsProjects(sources.settingsProjects);
  const registry = new Map<string, MemorySpaceLabelSources['registryProjects'][number]>();
  for (const project of sources.registryProjects) {
    if (!registry.has(project.projectId)) registry.set(project.projectId, project);
  }

  return (spaceId) => {
    if (spaceId === 'global') return '全局';
    if (spaceId.startsWith('bot:')) {
      const name = nonBlank(sources.botName(spaceId.slice(4)));
      return name ? `成员：${name}` : spaceId;
    }
    if (spaceId.startsWith('chat:')) {
      const title = nonBlank(sources.chatTitle(spaceId.slice(5)));
      return title ? `群：${title}` : spaceId;
    }
    if (!spaceId.startsWith('proj:')) return spaceId;

    const projectId = spaceId.slice(5);
    const project = registry.get(projectId);
    if (project?.kind === 'secretary') {
      return shown(nonBlank(sources.secretaryName(projectId)) ?? '秘书', spaceId);
    }
    if (project?.kind === 'scratch') return '临时会话';
    const saved = settings.get(projectId);
    if (saved) return shown(projectDisplayName(saved), spaceId);
    if (project && project.kind !== 'bot-home') {
      return shown(projectNameFromPath(project.canonicalPath), spaceId);
    }
    return spaceId;
  };
}
