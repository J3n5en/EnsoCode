/**
 * 远程节点界面（主窗口里的节点层）：宿主 renderer 经 rpc 隧道加载，
 * nodeId 以 hex 编进 host（标准 scheme 会把 host 转小写）。
 */
export const NODE_SETTINGS_SCHEME = 'enso-node';

/** 壳页之后的文档：主界面以顶层文档运行（iframe 里的拖拽区不生效），宿主平台经 query 带入 */
export type NodeShellRoute = { kind: 'shell' } | { kind: 'main'; platform: string };

const toHex = (text: string) =>
  [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** 独立远程控屏窗口：同一个节点主界面，只额外开一个窗口渲染控屏视图 */
export const REMOTE_SCREEN_WINDOW_QUERY = 'ensoWindow';
export const REMOTE_SCREEN_WINDOW_VALUE = 'remote-screen';

export function nodeShellUrl(nodeId: string): string {
  return `${NODE_SETTINGS_SCHEME}://${toHex(nodeId)}/shell.html`;
}

/** 相对壳页的主界面地址 */
export function nodeMainRendererPath(platform: string): string {
  return `r/index.html?platform=${encodeURIComponent(platform)}`;
}

/** 独立控屏窗口的地址：节点的主界面产物 + 让 renderer 只挂控屏视图的标记 */
export function remoteScreenWindowUrl(nodeId: string, platform: string): string {
  return `${NODE_SETTINGS_SCHEME}://${toHex(nodeId)}/${nodeMainRendererPath(platform)}&${REMOTE_SCREEN_WINDOW_QUERY}=${REMOTE_SCREEN_WINDOW_VALUE}`;
}

export function isRemoteScreenWindowUrl(raw: string): boolean {
  if (nodeShellRoute(raw)?.kind !== 'main') return false;
  try {
    return new URL(raw).searchParams.get(REMOTE_SCREEN_WINDOW_QUERY) === REMOTE_SCREEN_WINDOW_VALUE;
  } catch {
    return false;
  }
}

export function nodeShellRoute(href: string): NodeShellRoute | null {
  const parsed = parseNodeSettingsUrl(href);
  if (!parsed) return null;
  const query = new URL(href).searchParams;
  if (parsed.path === 'shell.html') return { kind: 'shell' };
  const platform = query.get('platform');
  return parsed.path === 'r/index.html' && platform ? { kind: 'main', platform } : null;
}

export function parseNodeSettingsUrl(raw: string): { nodeId: string; path: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const hex = url.hostname;
  if (url.protocol !== `${NODE_SETTINGS_SCHEME}:` || !hex || !/^(?:[0-9a-f]{2})+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? []);
  let nodeId: string;
  try {
    nodeId = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return { nodeId, path: url.pathname.replace(/^\//, '') };
}
