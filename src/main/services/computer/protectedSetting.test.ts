import { describe, expect, it } from 'vitest';
import { isProtectedAuthText } from './protectedSetting';

describe('isProtectedAuthText', () => {
  it('放行 macOS 系统认证与锁屏普通文案，继续拦截 Windows 安全中心凭据框', () => {
    expect(isProtectedAuthText('锁屏正在尝试修改系统设置')).toBe(false);
    expect(isProtectedAuthText('Touch ID or enter password to allow this')).toBe(false);
    expect(isProtectedAuthText('不活跃时关闭显示器、锁屏\n需要密码\n触控 ID')).toBe(false);
    expect(isProtectedAuthText('用户帐户控制')).toBe(false);
    expect(isProtectedAuthText('User Account Control')).toBe(false);
    expect(isProtectedAuthText('Windows 安全中心')).toBe(true);
    expect(isProtectedAuthText('Windows Security')).toBe(true);
    expect(isProtectedAuthText('notepad\n无标题 - 记事本')).toBe(false);
  });
});
