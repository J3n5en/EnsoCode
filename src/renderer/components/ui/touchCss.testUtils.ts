import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from 'tailwindcss';

/**
 * 编译一串 Tailwind 类名，返回触屏（hover: none）下实际生效的声明，后写的覆盖先写的。
 * 不在 hover 媒体查询里的基础类名也算进来，所以结果就是触屏上这个元素拿到的样式。
 */
export async function touchDeclarations(className: string): Promise<Record<string, string>> {
  const compiler = await compile('@import "tailwindcss";', {
    loadStylesheet: async () => {
      const path = fileURLToPath(import.meta.resolve('tailwindcss/index.css'));
      return { path, base: path, content: readFileSync(path, 'utf8') };
    },
  });
  const css = compiler.build(className.split(/\s+/)).replace(/@[a-z-]+[^{};]*;/g, '');
  const out: Record<string, string> = {};
  const stack: string[] = [];
  let buf = '';
  for (const ch of css) {
    if (ch === '{') {
      stack.push(buf.trim());
      buf = '';
    } else if (ch === '}') {
      const head = stack.pop() ?? '';
      const media = stack.filter((s) => s.startsWith('@media'));
      const appliesOnTouch = media.every((m) => !m.includes('hover: hover'));
      // 只取直接作用在元素本身的规则：:hover、group 悬停、:focus-visible 等触屏点一下也不该依赖
      const plain = !head.startsWith('@') && !/:(hover|focus|has|where|is)\b/.test(head);
      if (plain && appliesOnTouch) {
        for (const decl of buf.split(';')) {
          const at = decl.indexOf(':');
          if (at > 0) out[decl.slice(0, at).trim()] = decl.slice(at + 1).trim();
        }
      }
      buf = '';
    } else {
      buf += ch;
    }
  }
  return out;
}
