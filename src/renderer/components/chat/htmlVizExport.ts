import type { VizImageReply } from './htmlViz';

/** 宿主侧导出编排的结果：png 成功；svg 是降级（PNG 出不来时给能打开的文件）；failed 需要给用户提示 */
export type VizImageResult = { kind: 'png' } | { kind: 'svg'; reason: string } | { kind: 'failed' };

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 文件名带块序号与时间戳，同一会话导出多块不会互相覆盖 */
export function htmlVizExportFileName(
  ext: 'png' | 'svg',
  ordinal: number,
  now = new Date()
): string {
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const block = pad2(Math.max(1, Math.floor(ordinal) || 1));
  return `html-viz-${block}-${date}-${time}.${ext}`;
}

/** 本块在文档里所有 html-viz 块中的位置（1 起）；查不到就按第一块算，文件名总能用 */
export function vizBlockOrdinal(el: Element | null | undefined): number {
  if (!el) return 1;
  const blocks = el.ownerDocument.querySelectorAll('[data-enso="html-viz"]');
  const toIndex = (node: Element | null) =>
    node ? Array.prototype.indexOf.call(blocks, node) : -1;
  const index = toIndex(el);
  if (index >= 0) return index + 1;
  // 传进来的可能是块内节点，回退到最近的块祖先
  const owner = el.closest?.('[data-enso="html-viz"]') ?? null;
  const fallback = toIndex(owner);
  return fallback >= 0 ? fallback + 1 : 1;
}

let requestSeq = 0;

export interface VizImageDeps {
  /** 让内层导一次；超时、iframe 已卸载都该 reject，由这里收成 failed */
  request: (id: number) => Promise<VizImageReply>;
  /** 本块的序号，1 起 */
  ordinal: number;
  download: (data: Blob | string, fileName: string) => void;
  now?: () => Date;
}

/** fail-quiet：任何一步失败都收成 failed 交给调用方提示，绝不抛出 */
export async function exportVizImage(deps: VizImageDeps): Promise<VizImageResult> {
  let reply: VizImageReply;
  try {
    reply = await deps.request(++requestSeq);
  } catch {
    return { kind: 'failed' };
  }
  const stamp = deps.now?.() ?? new Date();
  try {
    if (reply.kind === 'png') {
      deps.download(reply.dataUrl, htmlVizExportFileName('png', deps.ordinal, stamp));
      return { kind: 'png' };
    }
    if (reply.kind === 'svg') {
      // downloadFile 把字符串当 URL，SVG 源码必须包成 Blob 才是文件内容
      deps.download(
        new Blob([reply.svg], { type: 'image/svg+xml' }),
        htmlVizExportFileName('svg', deps.ordinal, stamp)
      );
      return { kind: 'svg', reason: reply.reason };
    }
  } catch {
    return { kind: 'failed' };
  }
  return { kind: 'failed' };
}
