/**
 * 秘书通知质量检查的统一入口（薄分发器）。逻辑都在 src/tooling 下，这里只按子命令动态加载。
 *
 *   npx tsx scripts/secretary-outbox-audit.ts [--local-only] <extract|p0|gold|replay> [...args]
 *
 * 不带子命令时跑 p0。--local-only 只允许 extract / p0，并让 modelClient 拒绝一切出站调用。
 */
type Runner = (argv: string[]) => Promise<number>;

const COMMANDS: Record<string, { module: string; owner: string; local: boolean }> = {
  extract: {
    module: 'src/tooling/secretaryAudit/commands/extract.ts',
    owner: 'extract',
    local: true,
  },
  p0: { module: 'src/tooling/secretaryAudit/commands/p0.ts', owner: 'auditor', local: true },
  gold: { module: 'src/tooling/secretaryAudit/commands/gold.ts', owner: 'golden', local: false },
  replay: { module: 'src/tooling/secretaryReplay/command.ts', owner: 'replayer', local: false },
};

function usage(): string {
  return [
    '用法：npx tsx scripts/secretary-outbox-audit.ts [--local-only] <子命令> [参数]',
    '  extract                 抽取秘书入站回合，写 AUDIT/data/turns.jsonl',
    '  p0 (默认)               规则审计（不调用模型）；p0 sample-hits --per-rule 15 生成抽检包',
    '  gold sample|judge|calibrate  金标标注表与 LLM 评审',
    '  replay                  决策回放',
    '  --local-only            只允许 extract / p0，禁止任何模型调用',
  ].join('\n');
}

async function main(argv: string[]): Promise<number> {
  const localOnly = argv.includes('--local-only');
  const rest = argv.filter((arg) => arg !== '--local-only');
  if (rest[0] === '-h' || rest[0] === '--help' || rest[0] === 'help') {
    console.log(usage());
    return 0;
  }
  const name = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'p0';
  const args = rest[0] === name ? rest.slice(1) : rest;
  const command = COMMANDS[name];
  if (!command) {
    console.error(`未知子命令：${name}\n${usage()}`);
    return 2;
  }
  if (localOnly) {
    if (!command.local) {
      console.error(`--local-only 下不允许运行 ${name}：它会调用模型`);
      return 2;
    }
    process.env.ENSO_SECRETARY_AUDIT_LOCAL_ONLY = '1';
  }
  const href = new URL(`../${command.module}`, import.meta.url).href;
  let mod: { run?: Runner };
  try {
    mod = (await import(href)) as { run?: Runner };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (
      code === 'ERR_MODULE_NOT_FOUND' &&
      String(error).includes(command.module.split('/').pop() ?? '')
    ) {
      console.error(
        `子命令 ${name} 的模块还没有就绪：${command.module}（由 ${command.owner} 负责）`
      );
      return 3;
    }
    throw error;
  }
  if (typeof mod.run !== 'function') {
    console.error(`${command.module} 没有导出 run(argv)`);
    return 3;
  }
  return mod.run(args);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  }
);
