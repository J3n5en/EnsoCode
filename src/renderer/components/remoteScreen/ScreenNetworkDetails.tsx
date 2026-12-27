import { formatRttMs } from '@shared/pair/rtt';
import { Signal, SignalLow, SignalMedium } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { codecHint } from './screenCodecHint';
import {
  createNetworkSampler,
  formatBitrate,
  formatDuration,
  formatLoss,
  latencyLevel,
  type NetworkPath,
  type NetworkReading,
  type PeerSnapshot,
  phoneSystem,
} from './screenNetworkStats';

const REFRESH_MS = 1_000;
const APP_VERSION = import.meta.env.VITE_APP_VERSION;
const NONE = '—';

const LEVELS = {
  good: { Icon: Signal, label: 'Good', tone: 'text-emerald-300' },
  fair: { Icon: SignalMedium, label: 'Fair', tone: 'text-amber-300' },
  poor: { Icon: SignalLow, label: 'Poor', tone: 'text-red-300' },
  unknown: { Icon: Signal, label: null, tone: 'text-white/40' },
} as const;

const PATH_LABELS = {
  lan: 'Local network, direct',
  public: 'Public network, direct',
  direct: 'Direct link',
  relay: 'Via relay',
} as const;

export interface ScreenNetworkDetailsProps {
  /** 读一次当前线路；没有连接时为 null。line 换了就从头统计 */
  read: () => Promise<{ line: unknown; snapshot: PeerSnapshot } | null>;
  targetFps: number;
  connectedAt: number | null;
  /** 这一场里电脑的报价有没有出现过 H.264；null 表示还没收到报价 */
  h264Offered?: boolean | null;
  className?: string;
}

function useNetworkReading(read: ScreenNetworkDetailsProps['read']) {
  const [state, setState] = useState<{ reading: NetworkReading | null; now: number }>(() => ({
    reading: null,
    now: Date.now(),
  }));
  const readRef = useRef(read);
  readRef.current = read;

  useEffect(() => {
    const sample = createNetworkSampler();
    let started = 0;
    let shown = 0;
    const refresh = async () => {
      started += 1;
      const turn = started;
      const result = await readRef.current().catch(() => null);
      // 关了面板，或后发的先回来了
      if (turn <= shown) return;
      shown = turn;
      setState({
        reading: result && sample(result.line, result.snapshot),
        now: Date.now(),
      });
    };
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      clearInterval(timer);
      shown = Number.POSITIVE_INFINITY;
    };
  }, []);

  return state;
}

function Row({ name, label, children }: { name: string; label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <dt className="shrink-0 text-white/60">{label}</dt>
      <dd
        data-enso={`screen-network-${name}`}
        className="min-w-0 break-all text-right font-mono text-white/90"
      >
        {children}
      </dd>
    </div>
  );
}

export function ScreenNetworkDetails({
  read,
  targetFps,
  connectedAt,
  h264Offered = null,
  className,
}: ScreenNetworkDetailsProps) {
  const { t } = useI18n();
  const { reading, now } = useNetworkReading(read);

  const rttMs = reading?.rttMs ?? null;
  const level = latencyLevel(rttMs) ?? 'unknown';
  const { Icon, label: levelLabel, tone } = LEVELS[level];
  const rates = reading?.rates;
  const show = (value: number | null | undefined, format: (value: number) => string) =>
    value == null ? NONE : format(value);
  const path: NetworkPath | null = reading?.path ?? null;
  const codecNote = codecHint(reading?.codec, h264Offered);
  const direct = path?.kind === 'relay' ? null : path;
  const ipText = (ip: string | null | undefined) =>
    path?.kind === 'relay' ? t('Not shown via relay') : (ip ?? NONE);

  return (
    <section
      data-enso="screen-network-details"
      aria-label={t('Network details')}
      onPointerDown={(ev) => ev.stopPropagation()}
      className={cn(
        'max-h-[calc(100%-1rem)] w-[min(20rem,calc(100%-1rem))] touch-pan-y overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-neutral-950/95 p-3 text-xs text-white shadow-2xl backdrop-blur select-none sm:w-[min(38rem,calc(100%-1rem))]',
        className
      )}
    >
      <div
        data-enso="screen-network-latency"
        data-level={level}
        className="flex items-center gap-2 pb-2"
      >
        <Icon className={cn('h-5 w-5 shrink-0', tone)} aria-hidden="true" />
        <span className="font-semibold text-white/85">{t('Network latency (round trip)')}</span>
        <span className={cn('ml-auto shrink-0 font-mono text-sm font-semibold', tone)}>
          {formatRttMs(rttMs) ?? NONE}
          {levelLabel && <span className="ml-1.5 font-sans text-[11px]">{t(levelLabel)}</span>}
        </span>
      </div>

      <div className="sm:grid sm:grid-cols-2 sm:gap-x-5">
        <dl className="border-t border-white/10 py-1.5">
          <Row name="frame-delay" label={t('Frame delay')}>
            {show(rates?.frameDelayMs, (ms) => formatRttMs(ms) ?? NONE)}
          </Row>
          <p className="pb-1 text-[10px] leading-snug text-white/50">
            {t(
              'From the first data received to decoded on the local device. Leaves out capture and encoding on the remote computer, and the network.'
            )}
          </p>
          <Row name="fps" label={t('Frame rate')}>
            {show(rates?.fps, (fps) => String(Math.round(fps)))}
            <span className="text-white/50"> · {t('target {{fps}}', { fps: targetFps })}</span>
          </Row>
          <Row name="resolution" label={t('Received resolution')}>
            {reading?.frameSize ? `${reading.frameSize.width}×${reading.frameSize.height}` : NONE}
          </Row>
          <Row name="bandwidth" label={t('Bandwidth in use')}>
            {show(rates?.bitsPerSecond, formatBitrate)}
          </Row>
          <Row name="loss" label={t('Packet loss')}>
            {show(rates?.loss, formatLoss)}
          </Row>
          <Row name="codec" label={t('Video encoding')}>
            <span>
              {reading?.codec ?? NONE}
              {codecNote && <span className="text-white/50"> · {t(codecNote)}</span>}
            </span>
          </Row>
        </dl>

        <dl className="border-t border-white/10 pt-1.5">
          <Row name="duration" label={t('Connected for')}>
            {show(connectedAt, (since) => formatDuration(now - since))}
          </Row>
          <Row name="channel" label={t('Channel')}>
            {path ? [direct?.protocol, t(PATH_LABELS[path.kind])].filter(Boolean).join(' ') : NONE}
          </Row>
          <Row name="computer-ip" label={t('Remote IP')}>
            {ipText(direct?.desktopIp)}
          </Row>
          <Row name="phone-ip" label={t('Local IP')}>
            {ipText(direct?.phoneIp)}
          </Row>
          <Row name="computer-version" label={t('Remote version')}>
            {APP_VERSION ?? NONE}
          </Row>
          {/* 手机壳没有把自己的版本交给界面 */}
          <Row name="phone-version" label={t('Local version')}>
            {NONE}
          </Row>
          <Row name="phone-system" label={t('Local system')}>
            {phoneSystem(navigator.userAgent, navigator.maxTouchPoints) ?? NONE}
          </Row>
        </dl>
      </div>
    </section>
  );
}
