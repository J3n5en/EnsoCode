import { createServer, request as httpRequest, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

// electron-updater 下载更新包走的就是它依赖的这份 builder-util-runtime（HttpExecutor.doDownload）
const requireFromUpdater = createRequire(
  createRequire(import.meta.url).resolve('electron-updater')
);
const { CancellationError, CancellationToken, HttpExecutor } = requireFromUpdater(
  'builder-util-runtime'
) as {
  CancellationError: new () => Error;
  CancellationToken: new () => { cancel(): void };
  HttpExecutor: new () => {
    downloadToBuffer(url: URL, options: { cancellationToken: unknown }): Promise<Buffer>;
  };
};

/** 用 Node http 发请求的最小执行器（electron-updater 在 Electron 里换成 net.request，走同一个 doDownload） */
class NodeExecutor extends HttpExecutor {
  createRequest(options: object, callback: (response: unknown) => void) {
    return httpRequest(options, callback);
  }
}

let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});

describe('下载更新包时取消', () => {
  it('取消会断开底层连接：卡住的下载不留一条挂着的连接', async () => {
    let socketClosed!: () => void;
    const closed = new Promise<void>((resolve) => (socketClosed = resolve));
    let requested!: () => void;
    const gotRequest = new Promise<void>((resolve) => (requested = resolve));
    server = createServer((req, res) => {
      // 发一点就停住、也不关：模拟网络卡死
      res.writeHead(200, { 'content-length': '1000000' });
      res.write(Buffer.alloc(1000));
      req.socket.on('close', socketClosed);
      requested();
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const token = new CancellationToken();
    const settled = new NodeExecutor()
      .downloadToBuffer(new URL(`http://127.0.0.1:${port}/x.zip`), { cancellationToken: token })
      .then(
        () => 'resolved',
        (error: Error) => (error instanceof CancellationError ? 'cancelled' : error.message)
      );
    await gotRequest;
    token.cancel();
    await expect(settled).resolves.toBe('cancelled');
    const result = await Promise.race([
      closed.then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('still open'), 2_000)),
    ]);
    expect(result).toBe('closed');
  });
});
