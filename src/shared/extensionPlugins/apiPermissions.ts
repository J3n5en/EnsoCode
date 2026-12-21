import type { ExtensionPluginPermission } from './manifest';
import type { PluginHostApi } from './protocol';

/**
 * 每个宿主 API 需要的权限。空数组表示不查权限。
 * 非空表示满足其中任意一个即可，拒绝时点名的是第一项
 * （session.readAll 涵盖 session.read，所以读接口先写 session.read）。
 */
export const PERMISSION_DENIED_PREFIX = '插件未获授权：';

export function permissionDeniedMessage(permission: ExtensionPluginPermission): string {
  return `${PERMISSION_DENIED_PREFIX}${permission}`;
}

const SESSION_READ = ['session.read', 'session.readAll'] as const;
const SESSION_READ_ALL = ['session.readAll'] as const;
const INJECT = ['agent.inject'] as const;
const NONE = [] as const;

export const PLUGIN_API_PERMISSIONS = {
  'fs.readText': ['fs.read'],
  'fs.writeText': ['fs.write'],
  'net.fetch': ['net.fetch'],
  'ui.notify': ['ui.notify'],
  'ui.viewEvent': ['ui.view', 'ui.slot'],
  'ui.viewOpen': ['ui.view'],
  'ui.viewClose': ['ui.view'],
  'ui.statusUpdate': NONE,
  'ui.clipboard': ['ui.clipboard'],
  'ui.openExternal': ['ui.openExternal'],
  'composer.readDraft': ['composer.draft'],
  'composer.insertText': ['composer.draft'],
  'composer.replaceDraft': ['composer.draft'],
  'config.get': NONE,
  'config.set': NONE,
  'mcp.tools': ['mcp.call'],
  'mcp.call': ['mcp.call'],
  'tool.progress': NONE,
  'artifact.write': NONE,
  'contrib.register': NONE,
  'contrib.unregister': NONE,
  'host.capabilities': NONE,
  'plugin.call': ['plugin.call'],
  'contact.register': ['secretary.contact'],
  'contact.inbound': ['secretary.contact'],
  'contact.setStatus': ['secretary.contact'],
  'session.list': SESSION_READ,
  'session.status': SESSION_READ,
  'session.watchTurnEnd': SESSION_READ,
  'session.focus': ['session.focus'],
  'session.focusSubagent': ['session.focus'],
  'session.openChildRun': ['session.focus'],
  'session.create': ['session.create'],
  'session.inject': INJECT,
  'session.abort': INJECT,
  'session.answerAsk': INJECT,
  'session.setBadges': ['session.badge'],
  'session.getMetadata': ['session.metadata'],
  'session.setMetadata': ['session.metadata'],
  'session.listMetadata': ['session.metadata'],
  'claims.claim': INJECT,
  'claims.renew': INJECT,
  'claims.release': INJECT,
  'claims.list': INJECT,
  'threads.open': INJECT,
  'threads.bindPr': INJECT,
  'threads.routePrEvent': INJECT,
  'threads.list': INJECT,
  'agent.run': ['agent.run'],
  'agent.cancel': ['agent.run'],
} as const satisfies { readonly [A in PluginHostApi]: readonly ExtensionPluginPermission[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 缺的那一项权限；已满足或该 API 不查权限时返回 null。 */
export function missingPermission(
  api: PluginHostApi,
  args: unknown,
  granted: readonly string[]
): ExtensionPluginPermission | null {
  const required =
    api === 'session.list' && isRecord(args) && args.scope === 'all'
      ? SESSION_READ_ALL
      : PLUGIN_API_PERMISSIONS[api];
  if (required.length === 0 || required.some((permission) => granted.includes(permission)))
    return null;
  return required[0];
}
