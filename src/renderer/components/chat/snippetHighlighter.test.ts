import { beforeEach, describe, expect, it, vi } from 'vitest';

const codeToHtmlMock = vi.fn(
  (code: string, opts: { lang: string }) => `<pre data-lang="${opts.lang}">${code}</pre>`
);
const getMainHighlighterMock = vi.fn(async () => ({
  getLoadedLanguages: () => ['typescript', 'json', 'text'],
  codeToHtml: codeToHtmlMock,
}));

vi.mock('./codeHighlighter', () => ({
  CODE_THEME: { dark: 'github-dark', light: 'github-light' },
  getMainHighlighter: () => getMainHighlighterMock(),
}));

import {
  clearSnippetCache,
  codeToHtml,
  getSnippetCacheStats,
  MAX_CACHE_BYTES,
  snippetCacheKey,
} from './snippetHighlighter';

describe('snippetHighlighter', () => {
  beforeEach(() => {
    clearSnippetCache();
    codeToHtmlMock.mockClear();
    getMainHighlighterMock.mockClear();
  });

  it('使用轻量哈希键而不是整段源码字符串', () => {
    const big = 'const x = 1;\n'.repeat(500);
    const key = snippetCacheKey(big, 'typescript');
    expect(key.length).toBeLessThan(64);
    expect(key).not.toBe(snippetCacheKey(`${big}!`, 'typescript'));
    expect(key).not.toBe(snippetCacheKey(big, 'javascript'));
  });

  it('复用共享主线程高亮器并命中缓存', async () => {
    const first = await codeToHtml('const a = 1;', 'typescript');
    const second = await codeToHtml('const a = 1;', 'typescript');
    expect(first).toBe('<pre data-lang="typescript">const a = 1;</pre>');
    expect(second).toBe(first);
    expect(getMainHighlighterMock).toHaveBeenCalledTimes(1);
    expect(codeToHtmlMock).toHaveBeenCalledTimes(1);
    expect(getSnippetCacheStats().entries).toBe(1);
    expect(getSnippetCacheStats().bytes).toBeGreaterThan(0);
  });

  it('cacheable=false 不读写缓存', async () => {
    await codeToHtml('streaming', 'typescript', false);
    expect(getSnippetCacheStats().entries).toBe(0);
    expect(getSnippetCacheStats().bytes).toBe(0);
  });

  it('按 MAX_CACHE_BYTES (6MB) 淘汰最旧条目并精确回收字节计数', async () => {
    expect(MAX_CACHE_BYTES).toBe(6 * 1024 * 1024);
    // 每条 HTML 约 1.1M chars => ~2.2MB UTF-16，3 条超 6MB，应淘汰最早的
    const chunk = 'a'.repeat(1_100_000);
    await codeToHtml(`1:${chunk}`, 'typescript');
    await codeToHtml(`2:${chunk}`, 'typescript');
    await codeToHtml(`3:${chunk}`, 'typescript');
    const stats = getSnippetCacheStats();
    expect(stats.bytes).toBeLessThanOrEqual(MAX_CACHE_BYTES);
    expect(stats.entries).toBe(2);
    // 第 1 条已被淘汰，再次请求会重新调用 highlighter
    await codeToHtml(`1:${chunk}`, 'typescript');
    expect(codeToHtmlMock).toHaveBeenCalledTimes(4);
  });
});
