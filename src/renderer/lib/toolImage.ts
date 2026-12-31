import { routeLocalImageUrl } from '@shared/localImage';

/** 工具结果或消息里的图片块：支持外置 `local-image://` URL 或内联 base64，展开时才解析 URL */
export interface ToolImage {
  data?: string;
  imageUrl?: string;
  mimeType: string;
}

export interface ImageViewFacts {
  path: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
}

const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const hasPayload = (image: ToolImage) => Boolean(image.imageUrl || image.data);

const viewable = (image: ToolImage) =>
  hasPayload(image) && typeof image.mimeType === 'string' && VIEWABLE.has(image.mimeType);

/**
 * 结果里的图片块，优先第一个可显示的；都显示不了时取第一个，预览据此写明「图片无法显示」。
 * 返回原对象以保持引用稳定（行 memo 靠它判等）
 */
export function toolImageOf(content: readonly unknown[]): ToolImage | undefined {
  let fallback: ToolImage | undefined;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const image = part as {
      type?: unknown;
      data?: unknown;
      imageUrl?: unknown;
      mimeType?: unknown;
    };
    if (
      image.type !== 'image' ||
      (typeof image.imageUrl !== 'string' && typeof image.data !== 'string')
    ) {
      continue;
    }
    if (viewable(image as ToolImage)) return image as ToolImage;
    fallback ??= image as ToolImage;
  }
  return fallback;
}

const num = (value: unknown) => (typeof value === 'number' ? value : null);

/** ImageGen 的标题用第一条可读诊断。完整的结构化结果保留在展开区。 */
export function imageGenerationDiagnostic(output: string | null): string | null {
  if (!output?.trimStart().startsWith('{')) return null;
  try {
    const result: unknown = JSON.parse(output);
    if (!result || typeof result !== 'object' || !('diagnostics' in result)) return null;
    const { diagnostics } = result;
    if (!Array.isArray(diagnostics)) return null;
    return (
      diagnostics
        .find((line): line is string => typeof line === 'string' && !!line.trim())
        ?.trim() ?? null
    );
  } catch {
    return null;
  }
}

/** image_view 的元数据文本（可能带一行追加的 <source_reference>，只认第一行 JSON） */
export function parseImageViewFacts(output: string | null): ImageViewFacts | null {
  const line = output?.split('\n', 1)[0]?.trim();
  if (!line?.startsWith('{')) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object') return null;
  const value = record as Record<string, unknown>;
  return {
    path: typeof value.path === 'string' && value.path ? value.path : null,
    size: num(value.size),
    width: num(value.width),
    height: num(value.height),
  };
}

/**
 * 将消息/工具图片片段转为 `<img>` 可用的 src：
 * 优先使用外置缓存 `imageUrl`（桌面走 `local-image://`，远程 Web 经 `routeLocalImageUrl` 走 `/desk/li/` 代理），
 * 小图或历史内联消息回退为 `data:${mimeType};base64,${data}`。
 */
export function projectedImageSrc(image: ToolImage | undefined): string | null {
  if (!image) return null;
  if (image.imageUrl) return routeLocalImageUrl(image.imageUrl);
  if (image.data && image.mimeType) return `data:${image.mimeType};base64,${image.data}`;
  return null;
}

/**
 * 缩略图地址来自结果里的图片缓存或内联字节（仅白名单可显示 MIME）：
 * 大图由主进程外置到 `userData/cache/chat-images/` 经 `local-image://chat-image/` 协议提供，
 * 远程端经 `/desk/li/` 隧道按 sha256 哈希读取，不开放任意宿主路径。
 */
export function toolImageSrc(image: ToolImage | undefined): string | null {
  return image && viewable(image) ? projectedImageSrc(image) : null;
}
