/**
 * at 是 bench.mjs 记下的里程碑（毫秒时间戳）。precheck 到 launch 首尾相接，加起来就是安装器启动到新窗口。
 * 改前先卸载再解压，改后先解压再卸载，所以解压的终点取两种顺序里先到的那个。
 */
export const PHASES = [
  { key: 'total', label: '**点「重启更新」→ 新窗口**', span: (at) => [at.click, at.newWindow] },
  {
    key: 'sinceExit',
    label: '**旧进程退出 → 新窗口**',
    span: (at) => [at.oldAppGone, at.newWindow],
  },
  { key: 'handover', label: '点击 → 安装器启动', span: (at) => [at.click, at.installerStart] },
  { key: 'progress', label: '点击 → 安装进度窗', span: (at) => [at.click, at.progressWindow] },
  { key: 'oldExit', label: '点击 → 旧进程全部退出', span: (at) => [at.click, at.oldAppGone] },
  {
    key: 'precheck',
    label: '安装器自检与进程检查',
    span: (at) => [at.installerStart, Math.min(at.uninstallStart, at.extractStart)],
  },
  { key: 'uninstall', label: '卸载旧版', span: (at) => [at.uninstallStart, at.uninstallEnd] },
  { key: 'extract', label: '解压', span: (at) => [at.extractStart, extractEnd(at)] },
  {
    key: 'place',
    label: '放进安装目录、更新缓存',
    span: (at) => [Math.max(extractEnd(at), at.uninstallEnd), at.filesReady],
  },
  {
    key: 'finish',
    label: '注册表 / PATH / 右键菜单',
    span: (at) => [at.filesReady, at.newAppStart],
  },
  { key: 'launch', label: '新版启动 → 窗口出现', span: (at) => [at.newAppStart, at.newWindow] },
  { key: 'powershell', label: '其中 PowerShell 合计（含在上面各段里）' },
];

const extractEnd = (at) =>
  at.uninstallStart > at.extractStart ? at.uninstallStart : at.placeStart;

export function phaseDurations(at, helpers) {
  const result = {};
  for (const { key, span } of PHASES) {
    if (!span) continue;
    const [from, to] = span(at);
    if (!Number.isFinite(to - from))
      throw new Error(`missing milestone for ${key}: ${JSON.stringify(at)}`);
    result[key] = to - from;
  }
  const shells = helpers.filter(({ name }) => name === 'powershell.exe');
  result.powershell = shells.reduce((sum, { ms }) => sum + (ms ?? 0), 0);
  result.powershellCount = shells.length;
  return result;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const seconds = (ms) => (ms / 1000).toFixed(2);

function cell(runs, key) {
  const values = runs.map((run) => run.phases[key]);
  return `${seconds(median(values))}（${seconds(Math.min(...values))}–${seconds(Math.max(...values))}）`;
}

export function renderMarkdown(title, runs) {
  const labels = [...new Set(runs.map((run) => run.label))];
  const byLabel = labels.map((label) => runs.filter((run) => run.label === label));
  const lines = [
    `### ${title}`,
    '',
    '单位秒，中位数（最小–最大）',
    '',
    `| 阶段 | ${labels.map((label, i) => `${label}（${byLabel[i].length} 次）`).join(' | ')} |`,
    `| --- |${' --- |'.repeat(labels.length)}`,
    ...PHASES.map(
      ({ key, label }) => `| ${label} | ${byLabel.map((own) => cell(own, key)).join(' | ')} |`
    ),
    `| PowerShell 启动次数 | ${byLabel
      .map((own) => [...new Set(own.map((run) => run.phases.powershellCount))].join('/'))
      .join(' | ')} |`,
    '',
  ];
  return lines.join('\n');
}
