import {
  REMOTE_SCREEN_DRAG_HEARTBEAT_MS,
  type RemoteScreenInputCommand,
} from '@shared/computer/remoteScreen';
import { type CursorPoint, createScreenMoveSender } from './screenMoveSender';

export interface ScreenDragSender {
  /** 让电脑按下左键 */
  start(point: CursorPoint): void;
  /** 按着走；来不及发的旧位置直接被新的盖掉 */
  move(point: CursorPoint): void;
  /** 让电脑在这里松开。没在拖时什么也不做 */
  end(point: CursorPoint): void;
  /** 手势作废：在最后到过的位置松开。没在拖时什么也不做 */
  cancel(): void;
}

/** 实时拖动。电脑听不到动静会自己松开，所以停着不动时也要定时报平安 */
export function createScreenDragSender(
  send: (command: RemoteScreenInputCommand) => Promise<unknown>
): ScreenDragSender {
  let at: CursorPoint | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const moves = createScreenMoveSender((point) => send({ kind: 'dragMove', ...point }));

  const end = (point: CursorPoint) => {
    if (!at) return;
    at = null;
    clearInterval(heartbeat);
    moves.flush();
    // 没回音的不再算数，免得拖慢下一次拖动
    moves.cancel();
    void send({ kind: 'dragEnd', fx: point.fx, fy: point.fy });
  };
  const cancel = () => {
    if (at) end(at);
  };

  return {
    start({ fx, fy }) {
      cancel();
      at = { fx, fy };
      void send({ kind: 'dragStart', fx, fy });
      heartbeat = setInterval(() => {
        if (at) moves.push(at);
      }, REMOTE_SCREEN_DRAG_HEARTBEAT_MS);
    },
    move({ fx, fy }) {
      if (!at) return;
      at = { fx, fy };
      moves.push(at);
    },
    end,
    cancel,
  };
}
