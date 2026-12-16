/** systemd 单元：后台常驻 = 前台 `start` 交给 systemd 守护 */
import { CONFIG_ENV_KEYS } from './config';

export interface ServiceUnitOptions {
  node: string;
  script: string;
  /** 系统级单元的运行用户；省略即用户级单元 */
  user?: string;
  env: Record<string, string>;
}

const quote = (value: string) => (/\s/.test(value) ? `"${value}"` : value);

export function serviceUnit(options: ServiceUnitOptions): string {
  const system = options.user !== undefined;
  return [
    '[Unit]',
    'Description=EnsoCode Server',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    ...(system ? [`User=${options.user}`] : []),
    `ExecStart=${quote(options.node)} ${quote(options.script)} start`,
    ...Object.entries(options.env).map(([key, value]) => `Environment="${key}=${value}"`),
    'Restart=always',
    'RestartSec=3',
    'TimeoutStopSec=30',
    '',
    '[Install]',
    `WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
    '',
  ].join('\n');
}

/** 单元或 drop-in 文本里由 Environment= 钉死的 config.toml 管辖键（按 CONFIG_ENV_KEYS 顺序） */
export function pinnedConfigKeys(text: string): string[] {
  const assignments = text
    .split('\n')
    .map((line) => /^\s*Environment\s*=(.*)$/.exec(line)?.[1])
    .filter((rest) => rest !== undefined)
    .join(' ');
  return CONFIG_ENV_KEYS.filter((key) => new RegExp(`(?:^|[\\s"'])${key}=`).test(assignments));
}
