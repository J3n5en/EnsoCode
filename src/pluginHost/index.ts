import { AsyncLocalStorage } from 'node:async_hooks';
import { failHostProcess } from './children';
import { captureConsole, createProcessTransport, runPluginHost } from './host';
import { captureSharedConsole, createSharedProcessTransport, runSharedPluginHost } from './shared';

if (process.env.ENSO_PLUGIN_HOST_MODE === 'shared') {
  const scope = new AsyncLocalStorage<string>();
  const transport = createSharedProcessTransport(process);
  const send = transport.send;

  captureSharedConsole(console, scope, send);
  runSharedPluginHost(transport, scope);

  process.on('uncaughtException', (error) => {
    failHostProcess(
      error,
      (message) => {
        const pluginId = scope.getStore();
        if (pluginId) send({ t: 'mux', pluginId, frame: { t: 'log', level: 'error', message } });
        else send({ t: 'host-log', level: 'error', message });
      },
      (code) => process.exit(code)
    );
  });

  process.on('unhandledRejection', (reason) => {
    const message = `unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`;
    const pluginId = scope.getStore();
    if (pluginId) send({ t: 'mux', pluginId, frame: { t: 'log', level: 'error', message } });
    else send({ t: 'host-log', level: 'error', message });
  });
} else {
  const transport = createProcessTransport(process);
  const send = transport.send;

  captureConsole(console, send);
  runPluginHost(transport);

  process.on('uncaughtException', (error) => {
    failHostProcess(
      error,
      (message) => send({ t: 'log', level: 'error', message }),
      (code) => process.exit(code)
    );
  });

  process.on('unhandledRejection', (reason) => {
    send({
      t: 'log',
      level: 'error',
      message: `unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
    });
  });
}
