import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PairStatus } from '@shared/types/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from './cli';
import { CONFIG_FILE } from './config';

let dir: string;
let server: Server | null = null;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'enso-cli-'));
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

/** 假宿主：控制 socket 上按命令回固定 JSON */
async function fakeHost(reply: (cmd: string) => Record<string, unknown>) {
  const socketPath = path.join(dir, 'server.sock');
  server = createServer({ allowHalfOpen: true }, (socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
    });
    socket.on('end', () => {
      const { cmd } = JSON.parse(buffer.trim()) as { cmd: string };
      socket.end(`${JSON.stringify(reply(cmd))}\n`);
    });
  });
  await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
  return { socketPath, dataDir: dir, version: '0.0.0-test' };
}

const device = (pairId: string, relayUrl?: string) => ({
  pairId,
  deviceName: `phone-${pairId}`,
  pairedAt: 0,
  connected: false,
  phoneOnline: false,
  ...(relayUrl ? { relayUrl } : {}),
});

const pairStatus = (devices: ReturnType<typeof device>[]): PairStatus => ({
  relayUrl: 'https://relay.example.com',
  allowSelfSigned: false,
  pairing: false,
  secureStorage: true,
  devices,
});

const statusReply = (pair: PairStatus) => ({
  ok: true,
  pid: 1,
  version: '0.0.0-test',
  dataDir: dir,
  pair,
  update: {
    host: 'server',
    status: null,
    mode: 'npm',
    channel: 'stable',
    restartMethod: 'supervisor',
  },
  web: null,
});

describe('enso-server help', () => {
  it('lists the keys config.toml accepts with their exact form', async () => {
    expect(await runCommand(['--help'], { socketPath: '', dataDir: dir, version: '' })).toBe(true);
    const help = logs.join('\n');
    expect(help).toContain('relay_url = "https://relay.example.com"');
    expect(help).toContain('relay_self_signed = true');
    expect(help).toContain('npm_registry = ');
    expect(help).toContain('[web]');
    expect(help).toContain('public_url = ');
    expect(help).toMatch(/^\s+config\s.*自建中继/m);
  });
});

describe('enso-server status', () => {
  it('always shows the config file path and marks a missing file', async () => {
    const ctx = await fakeHost(() => statusReply(pairStatus([])));
    await runCommand(['status'], ctx);
    const file = path.join(dir, CONFIG_FILE);
    expect(logs).toContain(`配置: ${file}（未创建）`);

    logs.length = 0;
    writeFileSync(file, 'relay_url = "https://relay.example.com"\n');
    await runCommand(['status'], ctx);
    expect(logs).toContain(`配置: ${file}`);
  });

  it('shows the relay each device is bound to and flags the ones on another relay', async () => {
    const ctx = await fakeHost(() =>
      statusReply(
        pairStatus([
          device('p1', 'https://relay.example.com'),
          device('p2', 'https://old.example.com'),
        ])
      )
    );
    await runCommand(['status'], ctx);
    const p1 = logs.find((line) => line.includes('p1')) ?? '';
    const p2 = logs.find((line) => line.includes('p2')) ?? '';
    expect(p1).toContain('中继 https://relay.example.com');
    expect(p1).not.toContain('当前中继不同');
    expect(p2).toContain('中继 https://old.example.com');
    expect(p2).toContain('当前中继不同');
  });
});

describe('enso-server devices', () => {
  it('flags devices bound to a relay other than the current one', async () => {
    const ctx = await fakeHost(() => ({
      ok: true,
      status: pairStatus([
        device('p1', 'https://relay.example.com/'),
        device('p2', 'https://old.example.com'),
        device('p3'),
      ]),
    }));
    await runCommand(['devices'], ctx);
    const line = (id: string) => logs.find((l) => l.includes(id)) ?? '';
    expect(line('p1')).toContain('中继 https://relay.example.com');
    expect(line('p1')).not.toContain('当前中继不同');
    expect(line('p2')).toContain('当前中继不同');
    // 旧宿主不回设备中继：不显示也不误报
    expect(line('p3')).not.toContain('中继');
  });
});
