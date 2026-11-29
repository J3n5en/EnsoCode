import { describe, expect, it } from 'vitest';
import { grantExpands, grantOf, type PluginGrant } from './grant';
import { parseExtensionPluginManifest } from './manifest';

const grant = (patch: Partial<PluginGrant> = {}): PluginGrant => ({
  permissions: ['agent.tool', 'fs.read', 'net.fetch', 'mcp.server'],
  fsRead: ['docs'],
  fsWrite: [],
  netDomains: ['api.example.com'],
  mcp: [{ name: 'demo', command: 'node', args: ['server.js'], envKeys: [] }],
  mcpTools: ['search_context'],
  renderer: false,
  env: [],
  interop: [],
  intercepts: [],
  resident: false,
  styles: false,
  viewEmbeds: ['http://127.0.0.1:6080'],
  ...patch,
});

describe('grantExpands', () => {
  it('完全相同不算扩大', () => {
    expect(grantExpands(grant(), grant())).toBe(false);
  });

  it('删掉权限、缩小范围不算扩大', () => {
    expect(
      grantExpands(
        grant(),
        grant({ permissions: ['agent.tool'], fsRead: [], netDomains: [], mcp: [], mcpTools: [] })
      )
    ).toBe(false);
    expect(grantExpands(grant(), grant({ fsRead: ['docs/api'] }))).toBe(false);
    expect(grantExpands(grant({ styles: true }), grant())).toBe(false);
  });

  it.each<[string, Partial<PluginGrant>]>([
    ['新增权限', { permissions: ['agent.tool', 'fs.read', 'net.fetch', 'mcp.server', 'fs.write'] }],
    ['只加一个域名', { netDomains: ['api.example.com', 'evil.example.com'] }],
    ['fs 变宽', { fsRead: ['.'] }],
    ['fs 换成兄弟目录', { fsRead: ['docs2'] }],
    [
      '只改 MCP 命令',
      { mcp: [{ name: 'demo', command: 'bash', args: ['server.js'], envKeys: [] }] },
    ],
    [
      '只改 MCP 参数',
      { mcp: [{ name: 'demo', command: 'node', args: ['other.js'], envKeys: [] }] },
    ],
    [
      'MCP 新增 env 键',
      { mcp: [{ name: 'demo', command: 'node', args: ['server.js'], envKeys: ['TOKEN'] }] },
    ],
    ['新增 renderer', { renderer: true }],
    ['可调用的 MCP 工具变多', { mcpTools: ['search_context', 'enhance_prompt'] }],
    ['新增透传环境变量', { env: ['JAVA_HOME'] }],
    ['新增可调用的插件', { interop: ['other.plugin'] }],
    ['新增拦截事件', { intercepts: ['tool_call'] }],
    ['改为常驻', { resident: true }],
    ['主题开始带 CSS', { styles: true }],
    ['嵌入新的外部页面 origin', { viewEmbeds: ['http://127.0.0.1:6080', 'https://a.example.com'] }],
    ['嵌入页面换了端口', { viewEmbeds: ['http://127.0.0.1:6081'] }],
  ])('%s 算扩大', (_label, patch) => {
    expect(grantExpands(grant(), grant(patch))).toBe(true);
  });

  it('去掉嵌入页面不算扩大', () => {
    expect(grantExpands(grant(), grant({ viewEmbeds: [] }))).toBe(false);
  });
});

describe('grantOf viewEmbeds', () => {
  const embedManifest = (embeds: string[]) => {
    const result = parseExtensionPluginManifest(
      {
        schemaVersion: 1,
        id: 'example.desk',
        name: 'Desk',
        version: '1.0.0',
        permissions: ['ui.view', 'ui.embed'],
        contributes: {
          views: [
            { id: 'notes', title: 'Notes', entry: 'notes.html' },
            ...embeds.map((embed, i) => ({ id: `v${i}`, title: `V${i}`, embed })),
          ],
        },
      },
      '0.2.12'
    );
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.manifest;
  };

  it('按 origin 去重排序，entry 页面不计', () => {
    expect(
      grantOf(
        embedManifest([
          'https://b.example.com/x',
          'http://127.0.0.1:6080/vnc.html',
          'https://b.example.com/y?z=1',
        ])
      ).viewEmbeds
    ).toEqual(['http://127.0.0.1:6080', 'https://b.example.com']);
    expect(grantOf(embedManifest([])).viewEmbeds).toEqual([]);
  });

  it('同一 origin 只改路径或参数不算扩大', () => {
    const before = grantOf(embedManifest(['http://127.0.0.1:6080/vnc.html?autoconnect=1']));
    const after = grantOf(embedManifest(['http://127.0.0.1:6080/other.html?resize=scale#x']));
    expect(grantExpands(before, after)).toBe(false);
    const moved = grantOf(embedManifest(['http://localhost:6080/vnc.html']));
    expect(grantExpands(before, moved)).toBe(true);
  });
});
