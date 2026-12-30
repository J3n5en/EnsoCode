// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./snippetHighlighter', () => ({
  codeToHtml: vi.fn(async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`),
}));
vi.mock('./CopyButton', () => ({ CopyButton: () => null }));

import { CodeBlock } from './CodeBlock';

describe('CodeBlock 文本选择', () => {
  it('未高亮与高亮后的代码块根节点都带 select-text', async () => {
    const initial = renderToStaticMarkup(
      createElement(CodeBlock, { code: 'const x = 1', language: 'ts' })
    );
    expect(initial).toContain('select-text');
    expect(initial).not.toContain('class="shiki"');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(CodeBlock, { code: 'const x = 1', language: 'ts' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-enso="code-block"] pre.shiki')).not.toBeNull();
    expect(host.querySelector('[data-enso="code-block"]')?.className).toContain('select-text');
    await act(async () => root.unmount());
    host.remove();
  });
});
