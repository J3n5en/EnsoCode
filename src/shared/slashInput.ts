/**
 * 中文输入法全角标点模式下句首 `/` 打成全角 `／`（NFKC 能转成 `/`），
 * 有的键盘把 `/` 打成顿号 `、`（NFKC 转不了，单独映射）。
 * 两者只在判定和解析时当半角 `/` 看，用户正文一律原样发送。
 */
const SLASH_ALIKE = new Set(['／', '、']);

/** 只换首字符、长度不变，可直接复用原串索引：解析命令用，正文不动 */
export function asciiSlashAtStart(text: string): string {
  return SLASH_ALIKE.has(text.charAt(0)) ? `/${text.slice(1)}` : text;
}

/** 判定用副本：整段 NFKC（全角字母也落回命令名），首字符的 `／` 与 `、` 当 `/` */
export function normalizeSlashToken(text: string): string {
  return asciiSlashAtStart(text.normalize('NFKC'));
}
