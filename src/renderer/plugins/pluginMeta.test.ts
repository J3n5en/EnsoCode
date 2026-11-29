import { describe, expect, it } from 'vitest';
import { pluginPermissionLabel } from './pluginMeta';

describe('pluginPermissionLabel', () => {
  it('ui.embed 有说明，不回退成权限名', () => {
    expect(pluginPermissionLabel('ui.embed')).not.toBe('ui.embed');
    expect(pluginPermissionLabel('ui.embed')).toContain('外部页面');
  });

  it('未知权限原样显示', () => {
    expect(pluginPermissionLabel('no.such')).toBe('no.such');
  });
});
