/** 各段按先后排列；from/to 是 bench.mjs 里程碑的名字 */
export const PHASES = [
  { key: 'total', label: '**点「重启更新」→ 新窗口**', from: 'click', to: 'newWindow' },
  { key: 'sinceExit', label: '**旧进程退出 → 新窗口**', from: 'oldAppGone', to: 'newWindow' },
  { key: 'handover', label: '点击 → 安装器启动', from: 'click', to: 'installerStart' },
  { key: 'oldExit', label: '点击 → 旧进程全部退出', from: 'click', to: 'oldAppGone' },
  { key: 'precheck', label: '安装器自检与进程检查', from: 'installerStart', to: 'uninstallStart' },
  { key: 'uninstall', label: '卸载旧版', from: 'uninstallStart', to: 'uninstallEnd' },
  { key: 'unpack', label: '释放内嵌 7z', from: 'uninstallEnd', to: 'extractStart' },
  { key: 'extract', label: '解压', from: 'extractStart', to: 'placeStart' },
  { key: 'place', label: '放进安装目录', from: 'placeStart', to: 'cacheStart' },
  { key: 'cache', label: '复制安装包到更新缓存', from: 'cacheStart', to: 'filesReady' },
  { key: 'finish', label: '注册表 / PATH / 右键菜单', from: 'filesReady', to: 'newAppStart' },
  { key: 'launch', label: '新版启动 → 窗口出现', from: 'newAppStart', to: 'newWindow' },
  { key: 'powershell', label: '其中 PowerShell 合计（含在上面各段里）' },
];

export function phaseDurations(at, helpers) {
  const result = {};
  for (const { key, from, to } of PHASES) {
    if (from) result[key] = at[from] != null && at[to] != null ? at[to] - at[from] : null;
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
  const values = runs.map((run) => run.phases[key]).filter((value) => value !== null);
  if (!values.length) return '—';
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
