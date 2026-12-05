import { EventEmitter } from 'node:events';
import { runPluginHost } from '../../../pluginHost/host';
import { runSharedPluginHost } from '../../../pluginHost/shared';

/** 进程内插件宿主测试桩：按首帧自动支持单插件与共享宿主（mux）两种模式 */
export class InProcessPluginChild extends EventEmitter {
  pid = 1;
  private handler: ((m: unknown) => void) | null = null;
  private shared = false;

  constructor() {
    super();
    queueMicrotask(() => this.emit('spawn'));
  }

  private ensureHost(first: unknown): void {
    if (this.handler) return;
    const t = typeof first === 'object' && first !== null ? (first as { t?: string }).t : undefined;
    this.shared = t === 'mux' || t === 'host-shutdown';
    if (this.shared) {
      runSharedPluginHost({
        send: (m) => queueMicrotask(() => this.emit('message', m)),
        onMessage: (h) => {
          this.handler = h;
        },
        exit: (code) => queueMicrotask(() => this.emit('exit', code)),
      });
    } else {
      runPluginHost({
        send: (m) => queueMicrotask(() => this.emit('message', m)),
        onMessage: (h) => {
          this.handler = h;
        },
      });
    }
  }

  postMessage(m: unknown): void {
    queueMicrotask(() => {
      this.ensureHost(m);
      this.handler?.(m);
      if (
        !this.shared &&
        typeof m === 'object' &&
        m !== null &&
        (m as { t?: string }).t === 'shutdown'
      ) {
        this.emit('exit', 0);
      }
    });
  }

  kill(): boolean {
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
}
