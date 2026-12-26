import {
  REMOTE_SCREEN_RELAY_LIMIT,
  type RemoteScreenQualityOptions,
  type RemoteScreenRelayLimit,
  type RemoteScreenStreamOptions,
  raiseRelayLimit,
} from '@shared/computer/remoteScreen';
import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** 手机到电脑走中继时附带的画面上限；只活在这次连接里，绝不写进记住的选项 */
export function useRelayLimit(link: RemoteLinkStatus | null) {
  // 断线期间沿用断线前的线路，连回来再看
  const viaRelayRef = useRef(false);
  if (link?.state === 'online') viaRelayRef.current = link.transport === 'relay';
  const viaRelay = viaRelayRef.current;

  const [limit, setLimit] = useState<RemoteScreenRelayLimit>(REMOTE_SCREEN_RELAY_LIMIT);
  const limitRef = useRef(limit);
  /** null：发出去没成功，要重发 */
  const sentRef = useRef<RemoteScreenRelayLimit | undefined | null>(undefined);
  const set = useCallback((next: RemoteScreenRelayLimit) => {
    limitRef.current = next;
    setLimit(next);
  }, []);
  const reset = useCallback(() => set(REMOTE_SCREEN_RELAY_LIMIT), [set]);

  useEffect(() => {
    if (!viaRelay) reset();
  }, [reset, viaRelay]);

  const current = useCallback(() => (viaRelayRef.current ? limitRef.current : undefined), []);
  return useMemo(
    () => ({
      /** 换连接后从默认上限重新开始 */
      reset,
      /** 用户在中继上亲手改了画质 */
      pick(patch: Partial<RemoteScreenQualityOptions>) {
        if (viaRelayRef.current) set(raiseRelayLimit(limitRef.current, patch));
      },
      /** 每次给电脑发选项都要经过这里，否则上限会被当成取消 */
      attach<T extends object>(opts: T): T & Pick<RemoteScreenStreamOptions, 'relayLimit'> {
        const relayLimit = current();
        sentRef.current = relayLimit;
        return relayLimit ? { ...opts, relayLimit } : opts;
      },
      /** 电脑手里的上限已经过时 */
      stale: () => sentRef.current !== current(),
      unsent() {
        sentRef.current = null;
      },
      active: viaRelay ? limit : undefined,
    }),
    [current, limit, reset, set, viaRelay]
  );
}
