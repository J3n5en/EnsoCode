import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  REMOTE_SCREEN_LOCK_INPUT_COOLDOWN_MS,
  REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS,
} from '@shared/computer/remoteScreen';

export interface LockInputAllowance {
  attemptsRemaining: number;
  /** 只在冷却中出现 */
  retryAfterMs?: number;
}

/** 锁屏时按过几次回车。落盘是为了重启 EnsoCode 也不清零；文件里没有按键内容 */
export class LockInputLimiter {
  private readonly count: { attempts: number; cooldownUntil: number };

  constructor(
    private readonly file: string | undefined,
    private readonly now: () => number
  ) {
    this.count = { attempts: 0, cooldownUntil: 0 };
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
      const { attempts, cooldownUntil } = saved ?? {};
      if (Number.isInteger(attempts)) this.count.attempts = Math.max(0, attempts as number);
      if (Number.isFinite(cooldownUntil)) this.count.cooldownUntil = cooldownUntil as number;
    } catch {}
  }

  allowance(): LockInputAllowance {
    // 系统时钟往回调时，也不会等得比一次冷却更久
    const wait = Math.min(
      this.count.cooldownUntil - this.now(),
      REMOTE_SCREEN_LOCK_INPUT_COOLDOWN_MS
    );
    return {
      attemptsRemaining: Math.max(0, REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS - this.count.attempts),
      ...(wait > 0 ? { retryAfterMs: wait } : {}),
    };
  }

  submitted(): void {
    this.count.attempts += 1;
    if (this.count.attempts >= REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS) {
      this.count.cooldownUntil = this.now() + REMOTE_SCREEN_LOCK_INPUT_COOLDOWN_MS;
    }
    this.save();
  }

  /** Windows 上由锁屏服务计数并落盘，这里照抄它的结果给手机看 */
  adopt({ attemptsRemaining, retryAfterMs = 0 }: LockInputAllowance): void {
    this.count.attempts = REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS - attemptsRemaining;
    this.count.cooldownUntil = retryAfterMs > 0 ? this.now() + retryAfterMs : 0;
    this.save();
  }

  /** 只在电脑真正解锁时调用 */
  reset(): void {
    if (this.count.attempts === 0 && this.count.cooldownUntil === 0) return;
    this.count.attempts = 0;
    this.count.cooldownUntil = 0;
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.count), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      console.warn('[remote-screen] could not save the lock screen attempt count');
    }
  }
}
