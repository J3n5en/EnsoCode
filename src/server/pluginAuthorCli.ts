import { PLUGIN_USAGE, runPluginCommand } from './pluginCli';

const ACTIONS = ['init', 'validate', 'pack', 'testing'] as const;

/** 只保留作者会跑的子命令。管理类命令要连上正在运行的 EnsoCode，这份脚本不提供。 */
function authorUsage(): string {
  const kept: string[] = [];
  let keepContinuation = false;
  for (const line of PLUGIN_USAGE.split('\n')) {
    const token = line.trim().split(' ')[0] ?? '';
    const action = (ACTIONS as readonly string[]).includes(token);
    const continuation = keepContinuation && /^\s+\[/.test(line);
    if (action || continuation) {
      kept.push(line);
      keepContinuation = true;
    } else {
      keepContinuation = false;
    }
  }
  return ['用法: <作者命令> plugin <action>', '', ...kept].join('\n');
}

function selfCommand(): string {
  return `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(process.argv[1] ?? '')}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === 'plugin') args.shift();
  const action = args[0];
  if (!action || action === 'help' || action === '--help' || action === '-h') {
    console.log(authorUsage());
    return;
  }
  if (!(ACTIONS as readonly string[]).includes(action)) {
    console.error(authorUsage());
    process.exitCode = 1;
    return;
  }
  try {
    await runPluginCommand(args, {
      call: async () => {
        throw new Error('这个命令不连接正在运行的 EnsoCode');
      },
      confirm: async () => false,
      ask: async () => '',
      log: (line) => console.log(line),
      cwd: process.cwd(),
      interactive: false,
      afterInit(dir) {
        const self = selfCommand();
        console.log('下一步：');
        console.log(`  cd ${dir}`);
        console.log(`  ${self} plugin validate .`);
        console.log(`  ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} --test`);
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

void main();
