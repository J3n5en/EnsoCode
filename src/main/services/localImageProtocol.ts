import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { net } from '@platform';
import { sniffAvatar } from '@shared/bots/cardPng';
import { sniffImageMime } from '@shared/imageSniff';
import {
  BOT_AVATAR_HOST,
  CHAT_IMAGE_HOST,
  IMAGE_EXTENSIONS,
  isMediaPath,
  isVideoPath,
  LOCAL_IMAGE_SCHEME,
  localImageUrlToPath,
  mediaExtension,
  PLUGIN_ASSET_HOST,
  PROJECT_ICON_HOST,
  REMOTE_FETCH_HOST,
  SECRETARY_AVATAR_HOST,
  SECRETARY_REPORT_HOST,
} from '@shared/localImage';
import { isBotId } from '@shared/types/bot';
import { resolveChatImageCachePath } from './chatImageCache';

let botAvatarResolver: (botId: string) => string | null = () => null;

export function setBotAvatarResolver(resolve: (botId: string) => string | null): void {
  botAvatarResolver = resolve;
}

export interface ProjectIconFile {
  path: string;
  mimeType?: string;
}

let projectIconResolver: (projectId: string) => Promise<ProjectIconFile | null> = async () => null;
export function setProjectIconResolver(
  resolve: (projectId: string) => Promise<ProjectIconFile | null>
): void {
  projectIconResolver = resolve;
}

let secretaryAvatarResolver: (secretaryId: string | null) => string | null = () => null;

export function setSecretaryAvatarResolver(
  resolve: (secretaryId: string | null) => string | null
): void {
  secretaryAvatarResolver = resolve;
}

let secretaryReportResolver: (conversationId: string, name: string) => string | null = () => null;

/** 报告截图：会话 id + 内容哈希文件名 → 副本路径；不认的返回 null */
export function setSecretaryReportResolver(
  resolve: (conversationId: string, name: string) => string | null
): void {
  secretaryReportResolver = resolve;
}

let pluginAssetResolver: ((pluginId: string, rel: string) => string | null) | null = null;

/** 插件图片和字体的真实路径。返回 null 表示拒绝。 */
export function setPluginAssetResolver(
  resolve: ((pluginId: string, rel: string) => string | null) | null
): void {
  pluginAssetResolver = resolve;
}

const defaultChatImageResolver = (filename: string): string | null =>
  resolveChatImageCachePath(filename);
// 缺省就指向 userData 内的缓存目录：无界面宿主（server）同样外置图片，不能等桌面端注册
let chatImageResolver: (filename: string) => string | null = defaultChatImageResolver;

/** 外置聊天/工具图片缓存：sha256 文件名 → userData/cache/chat-images/ 内的绝对路径；非法返回 null。传 null 恢复缺省 */
export function setChatImageResolver(resolve: ((filename: string) => string | null) | null): void {
  chatImageResolver = resolve ?? defaultChatImageResolver;
}

/** botId → 该成员 avatar.png；非法 id / 无图返回 null */
export function botAvatarFile(botId: string): string | null {
  return isBotId(botId) ? botAvatarResolver(botId) : null;
}

/**
 * `local-image://` 特权协议：为渲染层提供背景图媒体能力。
 * - 本地图片/视频：白名单扩展名校验后直接读盘（视频支持 Range 分片）
 * - `local-image://remote-fetch/?url=...`：主进程 net.fetch 代理远程图片，
 *   绕开渲染层的 CSP/CORS/重定向限制
 */

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogg: 'video/ogg',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
};

const FONT_TYPES: Record<string, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

/** 远程桌面隧道复用同一套校验：浏览器里的 local-image 请求经隧道转到这里 */
export async function handleLocalImageRequest(
  rawUrl: string,
  rangeHeader: string | null
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return new Response('Bad URL', { status: 400 });
  }
  if (url.protocol !== `${LOCAL_IMAGE_SCHEME}:`) return new Response('Bad URL', { status: 400 });
  if (url.hostname === REMOTE_FETCH_HOST) {
    return proxyRemoteImage(url);
  }
  if (url.hostname === BOT_AVATAR_HOST) {
    return serveBotAvatar(decodeURIComponent(url.pathname.slice(1)));
  }
  if (url.hostname === PROJECT_ICON_HOST) return serveProjectIcon(url);
  if (url.hostname === SECRETARY_AVATAR_HOST) return serveSecretaryAvatar(url);
  if (url.hostname === PLUGIN_ASSET_HOST) return servePluginAsset(url);
  if (url.hostname === SECRETARY_REPORT_HOST) return serveSecretaryReport(url);
  if (url.hostname === CHAT_IMAGE_HOST) return serveChatImage(url);
  return serveLocalMedia(url, rangeHeader);
}

const PROJECT_ICON_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);

function projectIconId(url: URL): { id: string } | { error: 400 | 403 } {
  const rawParts = url.pathname.split('/').filter((part) => part.length > 0);
  if (rawParts.length !== 1) return { error: 403 };
  const decoded = decodeSegment(rawParts[0] ?? '');
  if (decoded === null) return { error: 400 };
  if (!decoded || decoded.includes('..') || !/^[a-zA-Z0-9_-]+$/.test(decoded)) {
    return { error: 403 };
  }
  return { id: decoded };
}

async function serveProjectIcon(url: URL): Promise<Response> {
  const target = projectIconId(url);
  if ('error' in target) {
    return new Response(target.error === 400 ? 'Bad path' : 'Forbidden', { status: target.error });
  }
  let file: ProjectIconFile | null;
  try {
    file = await projectIconResolver(target.id);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (!file?.path) return new Response('Not found', { status: 404 });
  return serveProjectIconFile(file.path);
}

async function serveProjectIconFile(file: string): Promise<Response> {
  try {
    const data = new Uint8Array(await readFile(file));
    const mime = sniffImageMime(data);
    if (!mime || !PROJECT_ICON_MIMES.has(mime)) return new Response('Forbidden', { status: 403 });
    return new Response(data, {
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'max-age=31536000',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

function pluginAssetType(ext: string): string | null {
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(ext)) return MIME_TYPES[ext] ?? null;
  return FONT_TYPES[ext] ?? null;
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function servePluginAsset(url: URL): Promise<Response> {
  const rawParts = url.pathname.split('/').filter((part) => part.length > 0);
  if (rawParts.length < 2) return new Response('Bad path', { status: 400 });
  const parts: string[] = [];
  for (const raw of rawParts) {
    const decoded = decodeSegment(raw);
    if (decoded === null) return new Response('Bad path', { status: 400 });
    parts.push(decoded);
  }
  const pluginId = parts[0] ?? '';
  const rel = parts.slice(1).join('/');
  const type = pluginAssetType(mediaExtension(rel));
  if (!type) return new Response('Forbidden', { status: 403 });
  let filePath: string | null;
  try {
    filePath = pluginAssetResolver?.(pluginId, rel) ?? null;
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (!filePath) return new Response('Not found', { status: 404 });
  try {
    const data = new Uint8Array(await readFile(filePath));
    // 字体跨源要 CORS。URL 带安装代号，可以长缓存。
    return new Response(data, {
      headers: {
        'Content-Type': type,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'max-age=31536000',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

async function serveSecretaryReport(url: URL): Promise<Response> {
  const parts = url.pathname
    .split('/')
    .filter((part) => part.length > 0)
    .map(decodeSegment);
  const [conversationId, name] = parts;
  if (parts.length !== 2 || !conversationId || !name)
    return new Response('Bad path', { status: 400 });
  const file = secretaryReportResolver(conversationId, name);
  const type = MIME_TYPES[mediaExtension(name)];
  if (!file || !type) return new Response('Not found', { status: 404 });
  try {
    // 文件名就是内容哈希，同一地址内容不变
    return new Response(new Uint8Array(await readFile(file)), {
      headers: { 'Content-Type': type, 'Cache-Control': 'max-age=31536000' },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

async function serveChatImage(url: URL): Promise<Response> {
  const rawParts = url.pathname.split('/').filter((part) => part.length > 0);
  if (rawParts.length !== 1) return new Response('Forbidden', { status: 403 });
  const name = decodeSegment(rawParts[0] ?? '');
  if (name === null) return new Response('Bad path', { status: 400 });
  const ext = mediaExtension(name);
  const type = (IMAGE_EXTENSIONS as readonly string[]).includes(ext) ? MIME_TYPES[ext] : undefined;
  if (!type) return new Response('Forbidden', { status: 403 });
  let filePath: string | null;
  try {
    filePath = chatImageResolver(name);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (!filePath) return new Response('Forbidden', { status: 403 });
  try {
    // 文件名为 sha256 内容哈希，内容不可变；CORS 供 ZoomableImage 右键复制 fetch 读字节
    return new Response(new Uint8Array(await readFile(filePath)), {
      headers: {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

async function serveBotAvatar(botId: string): Promise<Response> {
  const file = botAvatarFile(botId);
  if (!file) return new Response('Not found', { status: 404 });
  return serveAvatarFile(file, false);
}

function secretaryAvatarRequestName(url: URL): boolean {
  let name: string;
  try {
    name = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  return name === '/avatar.png';
}

async function serveSecretaryAvatar(url: URL): Promise<Response> {
  if (!secretaryAvatarRequestName(url)) return new Response('Forbidden', { status: 403 });
  // 多秘书时 URL 带 s=<秘书 id>；只有一个秘书时可以不带
  const file = secretaryAvatarResolver(url.searchParams.get('s'));
  if (!file) return new Response('Not found', { status: 404 });
  // 秘书头像可以是原样保存的 GIF；文件名仍是 avatar.png，类型按内容给
  return serveAvatarFile(file, true);
}

async function serveAvatarFile(file: string, allowGif: boolean): Promise<Response> {
  try {
    const data = new Uint8Array(await readFile(file));
    const format = sniffAvatar(data, allowGif);
    if (!format) return new Response('Forbidden', { status: 403 });
    // URL 带版本号，同一 URL 内容不变；CORS 供导出人物卡等 fetch 读字节
    return new Response(data, {
      headers: {
        'Content-Type': `image/${format}`,
        'Cache-Control': 'max-age=31536000',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

async function proxyRemoteImage(url: URL): Promise<Response> {
  const remote = url.searchParams.get('url');
  if (!remote || !/^https?:\/\//i.test(remote)) {
    return new Response('Bad request', { status: 400 });
  }
  try {
    const upstream = await net.fetch(remote, { redirect: 'follow' });
    const headers = new Headers();
    const contentType = upstream.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    headers.set('Access-Control-Allow-Origin', '*');
    // 同 URL 可缓存：预加载（new Image）与 CSS background 共享同一份字节；
    // 随机图刷新靠 URL 上的 _t nonce 区分，不靠禁缓存
    headers.set('Cache-Control', 'public, max-age=86400');
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return new Response('Fetch failed', { status: 502 });
  }
}

async function serveLocalMedia(url: URL, rangeHeader: string | null): Promise<Response> {
  const filePath = localImageUrlToPath(url);
  if (!filePath) return new Response('Bad path', { status: 400 });
  if (!isMediaPath(filePath)) return new Response('Forbidden', { status: 403 });

  const mime = MIME_TYPES[mediaExtension(filePath)] ?? 'application/octet-stream';

  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) return new Response('Not a file', { status: 400 });

    // 视频按 Range 分片流式返回，<video> 拖动进度依赖 206
    if (isVideoPath(filePath) && rangeHeader) {
      const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), stats.size - 1) : stats.size - 1;
        if (start <= end && start < stats.size) {
          const stream = createReadStream(filePath, { start, end });
          return new Response(Readable.toWeb(stream) as ReadableStream, {
            status: 206,
            headers: {
              'Content-Type': mime,
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${stats.size}`,
              'Accept-Ranges': 'bytes',
            },
          });
        }
        return new Response('Range Not Satisfiable', { status: 416 });
      }
    }

    if (isVideoPath(filePath)) {
      const stream = createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        headers: {
          'Content-Type': mime,
          'Content-Length': String(stats.size),
          'Accept-Ranges': 'bytes',
        },
      });
    }

    const data = await readFile(filePath);
    return new Response(new Uint8Array(data), { headers: { 'Content-Type': mime } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}
