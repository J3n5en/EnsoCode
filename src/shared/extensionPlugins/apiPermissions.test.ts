import { describe, expect, it } from 'vitest';
import {
  missingPermission,
  PERMISSION_DENIED_PREFIX,
  PLUGIN_API_PERMISSIONS,
  permissionDeniedMessage,
} from './apiPermissions';
import { PLUGIN_HOST_APIS, type PluginHostApi } from './protocol';

describe('PLUGIN_API_PERMISSIONS', () => {
  it('给每个宿主 API 一张权限表，拒绝时点名第一项', () => {
    expect(Object.keys(PLUGIN_API_PERMISSIONS).sort()).toEqual([...PLUGIN_HOST_APIS].sort());
    expect(permissionDeniedMessage('session.read')).toBe(`${PERMISSION_DENIED_PREFIX}session.read`);
  });

  it('空表放行，声明其中任一项也放行，缺的是第一项', () => {
    expect(missingPermission('config.get', {}, [])).toBeNull();
    expect(missingPermission('host.capabilities', undefined, [])).toBeNull();
    expect(missingPermission('fs.readText', {}, [])).toBe('fs.read');
    expect(missingPermission('fs.readText', {}, ['fs.write'])).toBe('fs.read');
    expect(missingPermission('fs.readText', {}, ['fs.read'])).toBeNull();
    expect(missingPermission('ui.viewClose', {}, [])).toBe('ui.view');
    expect(missingPermission('ui.viewEvent', {}, [])).toBe('ui.view');
    expect(missingPermission('ui.viewEvent', {}, ['ui.slot'])).toBeNull();
    expect(missingPermission('ui.viewEvent', {}, ['ui.view'])).toBeNull();
    expect(missingPermission('agent.cancel', {}, ['agent.run'])).toBeNull();
    expect(missingPermission('claims.list', {}, [])).toBe('agent.inject');
    expect(missingPermission('threads.open', {}, ['agent.inject'])).toBeNull();
    expect(missingPermission('mcp.tools', {}, [])).toBe('mcp.call');
    expect(missingPermission('contact.inbound', {}, [])).toBe('secretary.contact');
  });

  it('session.readAll 涵盖读取；session.list 的 scope all 只认 readAll', () => {
    for (const api of ['session.list', 'session.status', 'session.watchTurnEnd'] as const) {
      expect(missingPermission(api, {}, [])).toBe('session.read');
      expect(missingPermission(api, {}, ['session.read'])).toBeNull();
      expect(missingPermission(api, {}, ['session.readAll'])).toBeNull();
    }
    expect(missingPermission('session.list', { scope: 'all' }, ['session.read'])).toBe(
      'session.readAll'
    );
    expect(missingPermission('session.list', { scope: 'all' }, ['session.readAll'])).toBeNull();
    expect(missingPermission('session.list', { scope: 'project' }, ['session.read'])).toBeNull();
    expect(missingPermission('session.list', { scope: 'nope' }, [])).toBe('session.read');
  });

  it('未列出的形状不会被当成 scope all', () => {
    const api: PluginHostApi = 'session.list';
    expect(missingPermission(api, null, ['session.read'])).toBeNull();
    expect(missingPermission(api, ['all'], ['session.read'])).toBeNull();
    expect(missingPermission(api, { scope: 'ALL' }, ['session.read'])).toBeNull();
  });
});
