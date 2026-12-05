// 版本比较必须按 semver：字符串比会把 beta.9 判成比 beta.10 新，内测渠道的「有没有更高版本」就全错。
import { describe, expect, it } from 'vitest';
import { compareReleaseVersions, isNewerRelease } from './releaseVersion';

/** 严格升序的一组版本：前一个必须低于后一个 */
const ascending = [
  ['0.3.16-beta.9', '0.3.16-beta.10'],
  ['0.3.16-beta.34', '0.3.16-beta.36'],
  ['1.15.0-beta.9', '1.15.0-beta.10'],
  ['1.15.0-beta.36', '1.15.0'],
  ['1.14.0', '1.15.0-beta.1'],
  ['0.3.15', '0.3.16-beta.1'],
  ['1.0.0-alpha', '1.0.0-alpha.1'],
  ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
  ['1.0.0-alpha.beta', '1.0.0-beta'],
  ['1.0.0-beta.2', '1.0.0-beta.11'],
  ['1.0.0-beta.11', '1.0.0-rc.1'],
  ['0.3.16-rc.1', '0.3.16'],
  // 数字段按数值比，不是字典序
  ['2.0.0', '10.0.0'],
  ['0.3.9', '0.3.10'],
  // 超长数字标识符：转 Number 会丢精度，这里必须仍然正确
  ['0.3.16-beta.999999999999999999999', '0.3.16-beta.1000000000000000000000'],
  // 超长的字母预发布段仍然合法：照样低于同序号的正式版
  [`1.15.0-${'x'.repeat(300)}`, '1.15.0'],
] as const;

describe('compareReleaseVersions', () => {
  it.each(ascending)('%s 低于 %s', (lower, higher) => {
    expect(compareReleaseVersions(lower, higher)).toBe(-1);
    expect(compareReleaseVersions(higher, lower)).toBe(1);
  });

  it.each([
    ['0.3.16-beta.36', '0.3.16-beta.36'],
    // build metadata 不影响优先级
    ['1.15.0-beta.36', '1.15.0-beta.36+build.7'],
    ['1.15.0', '1.15.0+sha.abc123'],
    ['1.15.0+build.1', '1.15.0+build.2'],
    // v 前缀归一
    ['v1.15.0-beta.36', '1.15.0-beta.36'],
    // 前后空白不算版本差异
    [' 1.15.0\n', '1.15.0'],
  ])('%s 与 %s 相等', (left, right) => {
    expect(compareReleaseVersions(left, right)).toBe(0);
  });

  it.each([
    ['', '1.15.0'],
    ['   ', '1.15.0'],
    ['1.15.0', ''],
    // 只有两位：不是合法 semver，不比较（既不降级也不升级）
    ['1.15', '1.15.0'],
    ['1', '1.0.0'],
    ['1.15.0.1', '1.15.0'],
    ['1.15.0-', '1.15.0'],
    ['1.15.0-beta..1', '1.15.0-beta.1'],
    ['1.15.0+build..1', '1.15.0'],
    ['latest', '1.15.0'],
    ['nightly-2024-05-01', '1.15.0'],
    ['1.15.0-beta.1+build..2', '1.15.0'],
  ])('解析不了时返回 null：%s vs %s', (left, right) => {
    expect(compareReleaseVersions(left, right)).toBeNull();
  });

  it('比较是全序且可逆', () => {
    for (const [lower, higher] of ascending) {
      const forward = compareReleaseVersions(lower, higher);
      const reverse = compareReleaseVersions(higher, lower);
      expect(reverse).toBe(forward === null ? null : -forward);
    }
  });
});

describe('isNewerRelease', () => {
  it.each([
    ['0.3.16-beta.36', '0.3.16-beta.34', true],
    ['0.3.16-beta.34', '0.3.16-beta.36', false],
    ['1.15.0', '1.15.0-beta.36', true],
    ['1.15.0-beta.1', '1.14.0', true],
    ['0.3.16-beta.36', '0.3.16-beta.36', false],
    // 比不了就当没更新，不能当成「有更新」去触发下载
    ['latest', '0.3.16', false],
    ['', '0.3.16', false],
  ] as const)('%s vs %s → %s', (candidate, current, expected) => {
    expect(isNewerRelease(candidate, current)).toBe(expected);
  });
});
