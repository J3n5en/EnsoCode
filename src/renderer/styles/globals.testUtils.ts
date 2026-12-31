import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { compile } from 'tailwindcss';

const styles = resolve(process.cwd(), 'src/renderer/styles');
const require = createRequire(resolve(process.cwd(), 'package.json'));

/** 各级联测试编译同一份桌面入口，包括共享样式和两种界面风格。 */
export async function compileDesktopCss(candidates: string[]): Promise<string> {
  const compiler = await compile(readFileSync(resolve(styles, 'globals.css'), 'utf8'), {
    base: styles,
    loadStylesheet: async (id, base) => {
      if (id !== 'tailwindcss' && !id.startsWith('./')) {
        throw new Error(`unexpected import ${id}`);
      }
      const path =
        id === 'tailwindcss' ? require.resolve('tailwindcss/index.css') : resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') };
    },
  });
  return compiler.build(candidates);
}
