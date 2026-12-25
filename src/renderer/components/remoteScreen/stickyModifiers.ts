import { REMOTE_SCREEN_MODIFIERS, type RemoteScreenModifier } from '@shared/computer/remoteScreen';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const LOCK_HOLD_MS = 450;

/** once：只用于下一个键；locked：一直生效到再点一次 */
export type StickyState = 'once' | 'locked';
type StickyMap = Partial<Record<RemoteScreenModifier, StickyState>>;

const AFTER_TAP = { off: 'once', once: 'locked', locked: undefined } as const;

export interface StickyModifiers {
  active: RemoteScreenModifier[];
  stateOf: (modifier: RemoteScreenModifier) => StickyState | 'off';
  /** 手指按下修饰键：换到下一个状态，按住不放则锁定 */
  press: (modifier: RemoteScreenModifier) => void;
  /** 手指抬起：按住期间发过键的，像真键盘一样松开 */
  release: (modifier: RemoteScreenModifier) => void;
  /** 发出一个键或一次点击之后调用 */
  consume: () => void;
}

/**
 * 修饰键只记在手机上，随每个键一起发给电脑，由电脑按下、敲键、抬起一次做完，
 * 所以断线时电脑上没有按着的键。scope 变化（关键盘、切标签、断线、缩小）或切到后台时全部清掉。
 */
export function useStickyModifiers(scope: string | null): StickyModifiers {
  const [map, setMap] = useState<StickyMap>({});
  const mapRef = useRef(map);
  const heldRef = useRef(
    new Map<RemoteScreenModifier, { used: boolean; timer?: ReturnType<typeof setTimeout> }>()
  );

  const update = useCallback((next: StickyMap) => {
    mapRef.current = next;
    setMap(next);
  }, []);

  const press = useCallback(
    (modifier: RemoteScreenModifier) => {
      clearTimeout(heldRef.current.get(modifier)?.timer);
      const next = AFTER_TAP[mapRef.current[modifier] ?? 'off'];
      update({ ...mapRef.current, [modifier]: next });
      heldRef.current.set(modifier, {
        used: false,
        timer: next
          ? setTimeout(() => update({ ...mapRef.current, [modifier]: 'locked' }), LOCK_HOLD_MS)
          : undefined,
      });
    },
    [update]
  );

  const release = useCallback(
    (modifier: RemoteScreenModifier) => {
      const held = heldRef.current.get(modifier);
      if (!held) return;
      clearTimeout(held.timer);
      heldRef.current.delete(modifier);
      if (held.used) update({ ...mapRef.current, [modifier]: undefined });
    },
    [update]
  );

  const consume = useCallback(() => {
    const next = { ...mapRef.current };
    for (const modifier of REMOTE_SCREEN_MODIFIERS) {
      const held = heldRef.current.get(modifier);
      if (held) held.used = true;
      else if (next[modifier] === 'once') next[modifier] = undefined;
    }
    update(next);
  }, [update]);

  const reset = useCallback(() => {
    for (const held of heldRef.current.values()) clearTimeout(held.timer);
    heldRef.current.clear();
    update({});
  }, [update]);

  const scopeRef = useRef(scope);
  useEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    reset();
  }, [reset, scope]);

  useEffect(() => {
    const onHide = () => {
      if (document.hidden) reset();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      for (const held of heldRef.current.values()) clearTimeout(held.timer);
    };
  }, [reset]);

  return useMemo(
    () => ({
      active: REMOTE_SCREEN_MODIFIERS.filter((modifier) => map[modifier]),
      stateOf: (modifier) => map[modifier] ?? 'off',
      press,
      release,
      consume,
    }),
    [consume, map, press, release]
  );
}
