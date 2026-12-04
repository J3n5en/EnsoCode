import type { VizImageReply } from './htmlViz';

/** 宿主侧导出编排的结果：png 成功；svg 是降级（PNG 出不来时给能打开的文件）；failed 需要给用户提示 */
export type VizImageResult = { kind: 'png' } | { kind: 'svg'; reason: string } | { kind: 'failed' };

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 打开即激活、破坏页面语境或能借 SMIL 复活外链的元素：导出文件里一个都不能留。
 * SMIL 动画对静态导出本无意义（打开时永远从 0 时刻的基值画起），剥掉不改变画面。 */
const ACTIVE_ELEMENTS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
  'base',
  'noscript',
  'animate',
  'set',
  'animatetransform',
  'animatemotion',
  'discard',
]);
/** 被动发起请求的属性载体：只留 data: 与 #片段，外链/相对路径都在预览 CSP 下不可见，导出也不该复活 */
const PASSIVE_HREF_ELEMENTS = new Set(['image', 'use', 'feimage']);
const URL_IN_CSS = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi;
const HAS_URL_CSS = /url\(/i;

/** data: 与 #片段是导出文档自包含的；其余一律剥（http(s) 在预览里本就加载不出，相对路径指向的是用户本地文件） */
function isSelfContainedRef(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v.startsWith('data:') || v.startsWith('#');
}

/** 浏览器解析 URL 时会剔除 scheme 里的 tab/换行/回车（"java\tscript:" 照样执行），判定前先按浏览器口径剥掉 */
function urlSchemeText(value: string): string {
  return value
    .replace(/[\t\n\r]/g, '')
    .trim()
    .toLowerCase();
}

function isUnsafeAttr(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('on')) return true;
  if (lower === 'srcdoc') return true;
  const v = urlSchemeText(value);
  if (
    (lower === 'href' ||
      lower === 'xlink:href' ||
      lower === 'src' ||
      lower === 'action' ||
      lower === 'formaction') &&
    (v.startsWith('javascript:') || v.startsWith('vbscript:'))
  )
    return true;
  return false;
}

/** 样式串与表现属性里的 url() 逐个过滤：自包含的保留，外链与本地路径剥成 none */
function sanitizeUrlRefs(value: string): string {
  return value.replace(URL_IN_CSS, (match, _quote: string, target: string) =>
    isSelfContainedRef(target) ? match : 'none'
  );
}

function sanitizeElement(el: Element): void {
  for (const attr of [...el.attributes]) {
    const lower = attr.name.toLowerCase();
    if (isUnsafeAttr(attr.name, attr.value)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (
      PASSIVE_HREF_ELEMENTS.has(el.localName.toLowerCase()) &&
      (lower === 'href' || lower === 'xlink:href' || lower === 'src') &&
      !isSelfContainedRef(attr.value)
    ) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (lower === 'src' && attr.value.trim() !== '' && !isSelfContainedRef(attr.value)) {
      // img 等 HTML 元素的 src：相对路径（指向用户本地文件）与外链一样剥
      el.removeAttribute(attr.name);
      continue;
    }
    if (HAS_URL_CSS.test(attr.value)) {
      el.setAttribute(attr.name, sanitizeUrlRefs(attr.value));
    }
  }
}

/**
 * 导出的 SVG 文件落地即离开沙箱：浏览器直接打开它时脚本会执行、外链会请求。
 * 内层是不可信内容、且能伪造回包，所以清洗必须在宿主侧收口，不能指望沙箱里的序列化自觉。
 * 返回 null 表示输入根本不是可解析的 SVG，调用方按失败处理、不落盘。
 */
export function sanitizeVizSvg(svg: string): string | null {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (doc.querySelector('parsererror')) return null;
  const root = doc.documentElement;
  if (root?.localName !== 'svg' || root.namespaceURI !== SVG_NS) return null;
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (ACTIVE_ELEMENTS.has(el.localName.toLowerCase())) {
      el.parentNode?.removeChild(el);
      continue;
    }
    sanitizeElement(el);
  }
  return new XMLSerializer().serializeToString(root);
}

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
      // 内层内容不可信且能伪造回包：落盘前必须在宿主侧洗掉活动内容，否则用户一打开文件脚本就脱离沙箱执行
      const cleaned = sanitizeVizSvg(reply.svg);
      if (cleaned === null) return { kind: 'failed' };
      deps.download(
        new Blob([cleaned], { type: 'image/svg+xml' }),
        htmlVizExportFileName('svg', deps.ordinal, stamp)
      );
      return { kind: 'svg', reason: reply.reason };
    }
  } catch {
    return { kind: 'failed' };
  }
  return { kind: 'failed' };
}
