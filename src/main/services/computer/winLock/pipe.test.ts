import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { LockServiceClient } from './client';
import {
  isInstalledService,
  type NativePipe,
  openLockServicePipe,
  type PipeServerFacts,
  pipeError,
} from './pipe';

const REAL: PipeServerFacts = {
  pipeOwner: 'S-1-5-18',
  pipePid: 4321,
  service: {
    running: true,
    pid: 4321,
    account: 'LocalSystem',
    command: '"C:\\Program Files\\EnsoCode Lock Screen\\enso-lock-screen.exe" service',
  },
  programFiles: 'C:\\Program Files',
};
const service = (change: Partial<PipeServerFacts['service']>): PipeServerFacts => ({
  ...REAL,
  service: { ...REAL.service, ...change },
});

const IMPOSTORS: Array<[string, PipeServerFacts]> = [
  ['a pipe made by an ordinary user', { ...REAL, pipeOwner: 'S-1-5-21-1-2-3-1001' }],
  ['a pipe made by an elevated program', { ...REAL, pipeOwner: 'S-1-5-32-544' }],
  ['a pipe from another process than the service', { ...REAL, pipePid: 999 }],
  ['a pipe without a process', { ...service({ pid: 0 }), pipePid: 0 }],
  ['a stopped service', service({ running: false })],
  ['a service under another account', service({ account: '.\\jason' })],
  [
    'a service in a user folder',
    service({ command: '"C:\\Users\\a\\EnsoCode Lock Screen\\enso-lock-screen.exe" service' }),
  ],
  ['a service with other arguments', service({ command: `${REAL.service.command} x` })],
  [
    'an unquoted path another program could stand in for',
    service({ command: REAL.service.command.replaceAll('"', '') }),
  ],
];

const noService = async () => 'missing' as const;

function fakePipe(facts: () => PipeServerFacts) {
  const inbox: Buffer[] = [];
  const native = {
    facts,
    read: () => inbox.shift() ?? null,
    write: vi.fn((_data: Buffer) => undefined),
    close: vi.fn(),
  } satisfies NativePipe;
  return { native, inbox, open: () => openLockServicePipe(async () => native) };
}

describe('核实管道对端', () => {
  it('trusts only the installed SYSTEM service in Program Files', () => {
    expect(isInstalledService(REAL)).toBe(true);
    for (const [name, facts] of IMPOSTORS) expect(isInstalledService(facts), name).toBe(false);
  });

  it.each(IMPOSTORS)('never writes a byte to %s', async (_name, facts) => {
    const { native, open } = fakePipe(() => facts);
    const client = new LockServiceClient(open, noService, 0);
    expect(await client.state()).toBe('untrusted');
    expect(await client.press({ kind: 'text', text: 'a' }, () => true)).toEqual({ sent: false });
    expect(native.write).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalled();
  });

  it('treats a failed check as untrusted', async () => {
    const { native, open } = fakePipe(() => {
      throw new Error('cannot ask Windows');
    });
    expect(await new LockServiceClient(open, noService, 0).state()).toBe('untrusted');
    expect(native.write).not.toHaveBeenCalled();
  });

  it('waits out the moments when the real service is only just starting or leaving', async () => {
    let asked = 0;
    const { native, inbox, open } = fakePipe(() => {
      asked += 1;
      return asked < 4 ? service({ running: false }) : REAL;
    });
    native.write.mockImplementation(() => {
      expect(asked).toBe(4);
      inbox.push(Buffer.from('0400000081020000', 'hex'));
    });
    expect(await new LockServiceClient(open, noService).state()).toBe('ready');
  });

  it('talks to the real service on the very handle it checked', async () => {
    const { native, inbox, open } = fakePipe(() => REAL);
    native.write.mockImplementationOnce(() => {
      inbox.push(Buffer.from('0400000081020000', 'hex'));
    });
    const client = new LockServiceClient(open, noService, 0);
    expect(await client.state()).toBe('ready');
    client.keepConnected(false);
    await vi.waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['ENOENT', 'missing'],
    ['EBUSY', 'busy'],
    ['EACCES', 'refused'],
  ] as const)('%s means %s', { timeout: 10_000 }, async (code, state) => {
    const client = new LockServiceClient(
      () =>
        openLockServicePipe(async () => {
          throw pipeError(code);
        }),
      noService
    );
    expect(await client.state()).toBe(state);
    const onUnavailable = vi.fn();
    client.createPreview().start(
      { sessionId: 's', maxWidth: 1920, maxHeight: 1200, quality: 80 },
      {
        onFrame: vi.fn(),
        onUnavailable,
      }
    );
    // 别的程序暂时连着不是组件坏了
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(code !== 'EBUSY'), {
      timeout: 5_000,
    });
  });

  it('closes when the service goes away', async () => {
    const { native, open } = fakePipe(() => REAL);
    const stream = open();
    native.read = () => {
      throw pipeError('EIO');
    };
    await once(stream, 'close');
    expect(native.close).toHaveBeenCalledTimes(1);
  });
});
