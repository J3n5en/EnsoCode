import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PLUGIN_USAGE, pluginJsconfig, runPluginCommand } from './pluginCli';
import { PLUGIN_TESTING_SOURCE } from './pluginTesting';

const repo = process.cwd();
// Windows 检出是 CRLF
const skill = readFileSync(join(repo, '.agents/skills/enso-plugin/SKILL.md'), 'utf8').replaceAll(
  '\r\n',
  '\n'
);

interface SkillExample {
  heading: string;
  files: Record<string, string>;
}

/** 块的文件路径：js 第一行 `// <路径>`，html 第一行 `<!-- <路径> -->`，json 写在语言后面 */
function blockPath(language: string, info: string, code: string): string | undefined {
  if (language === 'json') return /^([\w./-]+\.json)$/.exec(info.trim())?.[1];
  const firstLine = code.split('\n', 1)[0] ?? '';
  if (language === 'js') return /^\/\/ ([\w./-]+\.m?js)$/.exec(firstLine)?.[1];
  return /^<!-- ([\w./-]+\.html) -->$/.exec(firstLine)?.[1];
}

/** 同一标题下的 js / json / html 块组成一个插件；bash 等其他语言的块不是文件 */
function skillExamples(): SkillExample[] {
  const examples: SkillExample[] = [];
  let heading = '';
  for (const match of skill.matchAll(/^(#{1,6}) (.+)$|^```(\w+)([^\n]*)\n([\s\S]*?)\n```$/gm)) {
    if (match[2]) {
      heading = match[2];
      continue;
    }
    const language = match[3] ?? '';
    if (!['js', 'json', 'html'].includes(language)) continue;
    const code = `${match[5] ?? ''}\n`;
    const file = blockPath(language, match[4] ?? '', code);
    if (!file) throw new Error(`「${heading}」下有一个 ${language} 块没有标明文件路径`);
    let example = examples.at(-1);
    if (example?.heading !== heading) {
      example = { heading, files: {} };
      examples.push(example);
    }
    if (example.files[file]) throw new Error(`「${heading}」下有两个 ${file}`);
    example.files[file] = code;
  }
  return examples;
}

const scratch = mkdtempSync(join(tmpdir(), 'enso-plugin-skill-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** 每组都要起 tsc 和 node --test 子进程，机器负载高时 5 秒默认超时不够 */
const SPAWN_TIMEOUT_MS = 60_000;

function writePlugin(index: number, files: Record<string, string>): string {
  const dir = join(scratch, String(index));
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), code);
  }
  return dir;
}

const silent = {
  call: async () => {
    throw new Error('不应连接服务');
  },
  confirm: async () => false,
  ask: async () => '',
  log: () => {},
  cwd: repo,
  interactive: false,
};

/** 失败时把 tsc / node --test 的输出放进错误里 */
function node(args: string[], cwd: string): void {
  try {
    execFileSync(process.execPath, args, { cwd, encoding: 'utf8' });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    throw new Error(`${args.join(' ')} 失败\n${stdout ?? ''}${stderr ?? ''}`);
  }
}

describe('enso-plugin skill 的代码块', () => {
  const examples = skillExamples();

  it('有清单、源码和测试', () => {
    const files = examples.flatMap((example) => Object.keys(example.files));
    expect(files).toEqual(
      expect.arrayContaining(['enso-plugin.json', 'main.mjs', 'ui.js', 'view.js', 'view.html'])
    );
    expect(files).toContain('test/main.test.mjs');
  });

  it.each(examples.map((example, index) => [example.heading, index, example.files] as const))(
    '%s：清单通过 validate，源码通过类型检查，测试通过 node --test',
    async (_heading, index, files) => {
      const dir = writePlugin(index, files);
      if (files['enso-plugin.json']) await runPluginCommand(['validate', dir], silent);
      const sources = Object.keys(files).filter(
        (file) => /\.m?js$/.test(file) && !file.startsWith('test/')
      );
      if (sources.length > 0) {
        writeFileSync(
          join(dir, 'jsconfig.json'),
          JSON.stringify(pluginJsconfig(join(repo, 'types/enso-plugin.d.ts'), sources))
        );
        node([join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'jsconfig.json'], dir);
      }
      if (Object.keys(files).some((file) => file.startsWith('test/'))) {
        writeFileSync(join(dir, 'enso-testing.mjs'), PLUGIN_TESTING_SOURCE);
        node(['--test'], dir);
      }
    },
    SPAWN_TIMEOUT_MS
  );

  it('提到的 enso-server plugin 子命令和参数都在 PLUGIN_USAGE 里', () => {
    const actions = new Set(
      PLUGIN_USAGE.split('\n').flatMap((line) =>
        /^ {2}\S/.test(line) ? line.split(' / ').map((part) => part.trim().split(' ')[0]) : []
      )
    );
    const mentions = [...skill.matchAll(/enso-server plugin ([a-z-]+)([^\n`]*)/g)];
    expect(mentions.length).toBeGreaterThan(5);
    for (const [, action, rest] of mentions) {
      expect(actions, action).toContain(action);
      for (const flag of rest?.match(/--[a-z-]+/g) ?? []) expect(PLUGIN_USAGE).toContain(flag);
    }
  });
});
