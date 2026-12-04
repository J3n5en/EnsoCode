import { extractAll, writeTurnsCache } from '../extract';
import { appDataDir, turnsCachePath } from '../paths';

function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => `${key}=${value}`)
    .join('  ');
}

function day(ms: number | null): string {
  return ms === null ? '-' : new Date(ms).toISOString().slice(0, 10);
}

/** secretary-outbox-audit extract [--app-data <dir>] [--out <file>]：全量抽取并写缓存 */
export async function run(argv: string[]): Promise<number> {
  let appData = appDataDir();
  let out = turnsCachePath();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app-data' && argv[i + 1]) appData = argv[++i] as string;
    else if (arg === '--out' && argv[i + 1]) out = argv[++i] as string;
  }
  const { turns, stats } = extractAll(appData);
  if (stats.conversations === 0) {
    console.error(
      `没有找到秘书会话（${appData}）${stats.errors.length ? `：${stats.errors.join('; ')}` : ''}`
    );
    return 1;
  }
  const file = writeTurnsCache(turns, out);
  console.log(
    `秘书项目 ${stats.secretaryProjects}，会话 ${stats.conversations}（无会话文件 ${stats.noSessionFile}）`
  );
  console.log(
    `会话文件 ${stats.files}（缺失 ${stats.missingFiles}，读取失败 ${stats.unreadableFiles}），损坏行 ${stats.badLines}`
  );
  console.log(
    `入站回合 ${stats.inboundTurns}，分叉复制 ${stats.forkDuplicates}，去重后 ${stats.uniqueTurns}（${day(stats.firstTsMs)} ~ ${day(stats.lastTsMs)}）`
  );
  console.log(`按来源：${formatCounts(stats.byOrigin)}`);
  console.log(`按成员：${formatCounts(stats.byMember)}`);
  console.log(`按反应：${formatCounts(stats.byReaction)}`);
  console.log(`请求静默但宿主照常通知（silence 与 reaction 不一致）：${stats.silenceNotHonored}`);
  for (const error of stats.errors.slice(0, 20)) console.log(`错误：${error}`);
  console.log(`缓存已写入 ${file}`);
  return 0;
}
