/**
 * 发布版本号比较（semver 顺序）。
 * 只认三段式：可选的 `v` 前缀、`major.minor.patch`、可选的 `-prerelease`、可选的 `+build`。
 * 解析不了就返回 null，让调用方「不做判断」，而不是把比不了当成「没有更新」。
 */

export type VersionOrder = -1 | 0 | 1;

const RELEASE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const IDENTIFIER = /^[0-9A-Za-z-]+$/;
const NUMERIC_IDENTIFIER = /^\d+$/;

interface ParsedVersion {
  /** 三段数字段原样保留：超长数字按位数比，避免转 Number 丢精度 */
  numbers: [string, string, string];
  prerelease: string[] | null;
}

function parse(version: string): ParsedVersion | null {
  const match = RELEASE_VERSION.exec(version.trim());
  if (!match) return null;
  const prerelease = match[4];
  const build = match[5];
  // `1.0.0-beta..1`、`1.0.0+-` 这类写法能过正则但不是版本号
  if (prerelease !== undefined && !prerelease.split('.').every((id) => IDENTIFIER.test(id))) {
    return null;
  }
  if (build !== undefined && !build.split('.').every((id) => IDENTIFIER.test(id))) return null;
  return {
    numbers: [match[1], match[2], match[3]],
    prerelease: prerelease === undefined ? null : prerelease.split('.'),
  };
}

/** 纯数字串按数值比，先比长度再比字典序，任意长度都精确 */
function compareNumeric(left: string, right: string): VersionOrder {
  const a = left.replace(/^0+(?=\d)/, '');
  const b = right.replace(/^0+(?=\d)/, '');
  if (a.length !== b.length) return a.length > b.length ? 1 : -1;
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

function comparePrerelease(left: string[] | null, right: string[] | null): VersionOrder {
  // 同序号的正式版高于预发布版：1.15.0 > 1.15.0-beta.36
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    const diff = compareIdentifier(left[i], right[i]);
    if (diff !== 0) return diff;
  }
  // 前缀相同时段数少的更低：1.0.0-alpha < 1.0.0-alpha.1
  if (left.length === right.length) return 0;
  return left.length > right.length ? 1 : -1;
}

function compareIdentifier(left: string, right: string): VersionOrder {
  if (left === right) return 0;
  const leftNumeric = NUMERIC_IDENTIFIER.test(left);
  const rightNumeric = NUMERIC_IDENTIFIER.test(right);
  if (leftNumeric && rightNumeric) return compareNumeric(left, right);
  // semver：数字标识符永远低于字母标识符
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left > right ? 1 : -1;
}

/**
 * 按 semver 顺序比较两个发布版本号。
 * build metadata（`+` 后面的部分）不参与比较，semver 规定它不影响优先级。
 * @returns -1 / 0 / 1；任一侧不是合法三段式版本时返回 null（不比较）
 */
export function compareReleaseVersions(left: string, right: string): VersionOrder | null {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    const diff = compareNumeric(a.numbers[i], b.numbers[i]);
    if (diff !== 0) return diff;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** candidate 是否比 current 新；比较不了（dev 构建、垃圾标签）一律当成没有更新 */
export function isNewerRelease(candidate: string, current: string): boolean {
  return compareReleaseVersions(candidate, current) === 1;
}
