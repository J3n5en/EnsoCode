/**
 * 应用层心跳：NAT/中间设备静默回收空闲 TCP 后，半开连接的 readyState 永远是
 * OPEN、close 事件永不触发，重连逻辑没机会启动。定期发 "ping"（中继以
 * setWebSocketAutoResponse 回 "pong"，不唤醒 DO），由 onDead 主动关闭并走既有
 * 重连路径（半开时 close 事件可能永不到达，调用方不能只 ws.close() 干等）。
 *
 * 周期探测必须连续 2 次超时才判死：一次 pong 迟到、或宿主 Electron Main
 * 被长任务堵住 8s+，都不该把健康链路拆掉。第 1 次超时立刻再探一次（同一
 * timeout），收到任何消息（pong 或业务帧）清零计数。手动 probe(timeoutMs)
 * 仍是单次超时即判死，用于回前台/唤醒/网络恢复时尽快发现半开链。
 */

const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 8_000;
/** 回前台探活基准超时：兼顾蜂窝 RRC 唤醒与跨境中继，避免 400ms 误杀健康链路 */
export const VISIBILITY_PROBE_MS = 1_000;
const ADAPTIVE_PROBE_MAX_MS = 2_500;

/** 根据历史 RTT 自适应放宽回前台探活超时，低延迟保持 1s，高延迟/弱网放宽至最多 2.5s */
export function adaptiveProbeTimeoutMs(lastRttMs: number | null | undefined): number {
  if (typeof lastRttMs !== 'number' || !Number.isFinite(lastRttMs) || lastRttMs < 0) {
    return VISIBILITY_PROBE_MS;
  }
  return Math.round(
    Math.min(ADAPTIVE_PROBE_MAX_MS, Math.max(VISIBILITY_PROBE_MS, lastRttMs * 3 + 250))
  );
}

export interface Heartbeat {
  /** 立即探测一次（回前台/睡眠唤醒/网络恢复时用），不等下个周期 */
  probe(timeoutMs?: number): void;
  /** 动态调整空闲心跳周期（如 WebRTC 直连活跃时放宽中继心跳以省电） */
  setIntervalMs(ms: number): void;
  stop(): void;
}

export function attachHeartbeat(
  ws: WebSocket,
  onDead: () => void,
  onRtt?: (ms: number) => void,
  options?: { intervalMs?: number }
): Heartbeat {
  let intervalMs = options?.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  /** 在途 deadline 到点即判死时记下到期时刻；周期探测的第 1 轮到点只会再探，记 null */
  let fatalAt: number | null = null;
  let pingAt: number | null = null;
  let misses = 0;
  let stopped = false;
  const clearIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const scheduleIdle = (): void => {
    clearIdle();
    if (stopped || ws.readyState !== 1) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      periodic();
    }, intervalMs);
  };
  const alive = (): void => {
    if (deadline) clearTimeout(deadline);
    deadline = null;
    fatalAt = null;
    misses = 0;
  };
  const ping = (timeoutMs: number, maxMisses: number): void => {
    if (stopped || ws.readyState !== 1) return;
    clearIdle();
    const now = Date.now();
    // 连续 visibility/focus/native-fg 不把更早的判死时刻往后推；已过期说明事件循环被冻结过，重新计时
    if (fatalAt !== null && fatalAt > now && fatalAt <= now + timeoutMs) return;
    pingAt = now;
    try {
      ws.send('ping');
    } catch {}
    if (deadline) clearTimeout(deadline);
    fatalAt = misses + 1 >= maxMisses ? now + timeoutMs : null;
    deadline = setTimeout(() => {
      deadline = null;
      fatalAt = null;
      if (stopped) return;
      misses += 1;
      if (misses < maxMisses) {
        ping(timeoutMs, maxMisses);
        return;
      }
      onDead();
    }, timeoutMs);
  };
  const probe = (timeoutMs = HEARTBEAT_TIMEOUT_MS): void => {
    ping(timeoutMs, 1);
  };
  const periodic = (): void => {
    if (deadline) return;
    ping(HEARTBEAT_TIMEOUT_MS, 2);
  };
  const onMessage = (event: Event): void => {
    alive();
    const data = (event as MessageEvent).data;
    if (data === 'pong' && pingAt !== null) {
      onRtt?.(Date.now() - pingAt);
      pingAt = null;
    }
    // 刚收到流量或 pong，顺延下次空闲 ping，避免活跃传输期间发冗余心跳
    scheduleIdle();
  };
  // 收到任何消息（含 pong、业务帧）都算存活；仅 pong 计 RTT
  ws.addEventListener('message', onMessage);
  const onOpen = (): void => periodic();
  ws.addEventListener('open', onOpen);
  if (ws.readyState === 1) periodic();
  return {
    probe,
    setIntervalMs(nextMs: number) {
      if (!Number.isFinite(nextMs) || nextMs <= 0 || nextMs === intervalMs) return;
      intervalMs = nextMs;
      if (!deadline && ws.readyState === 1) scheduleIdle();
    },
    stop() {
      stopped = true;
      clearIdle();
      alive();
      pingAt = null;
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('open', onOpen);
    },
  };
}
