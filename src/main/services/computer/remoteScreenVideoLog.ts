import type { MdnsOutcome } from './mdnsCandidate';

/** 每次视频尝试写一两行，只含类型、计数和状态；地址、候选、SDP 都不能进来 */
export interface VideoPath {
  local?: string;
  remote?: string;
  codec?: string;
}

export interface VideoAttempt {
  readonly number: number;
  offered(): void;
  answered(): void;
  iceState(state: string): void;
  candidate(side: 'local' | 'remote', candidate: string): void;
  mdns(outcome: MdnsOutcome, ms: number): void;
  firstFrame(): void;
  playing(path?: VideoPath): void;
  ended(by: 'phone' | 'computer', reason?: string): void;
  /** 会话结束；视频已经在播就不算失败 */
  stopped(reason: string): void;
}

const WINDOW_MS = 600_000;
const MAX_LINES = 30;
const CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx', 'relay']);

function candidateLabel(candidate: string): string | null {
  const match = /^(?:a=)?candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ (\w+)/i.exec(candidate);
  if (!match) return null;
  const [, address, type] = match;
  if (/\.local$/i.test(address)) return 'mdns';
  return `${CANDIDATE_TYPES.has(type) ? type : 'other'}/${address.includes(':') ? 'v6' : 'v4'}`;
}

/** 手机页面跟在原因后面的补充 */
const PHONE_DETAIL =
  /^(?:no-offer|play-blocked|ice-(?:new|checking|connected|completed|disconnected|failed|closed))$/;

/** 原因由手机页面传来，只收短横线连接的小写单词 */
function word(text: string): string {
  return text.length <= 40 && /^[a-z]+(?:-[a-z]+)*$/.test(text) ? text : 'other';
}

function add(counts: Map<string, number>, key: string | null): void {
  if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
}

function list(counts: Map<string, number>): string {
  return [...counts].map(([key, count]) => `${key}:${count}`).join(',') || 'none';
}

export function createVideoLog(now: () => number, resolvesMdns: boolean) {
  let windowStart = 0;
  let written = 0;
  let skipped = 0;

  const write = (text: string) => {
    if (now() - windowStart >= WINDOW_MS) {
      windowStart = now();
      written = 0;
    }
    if (written >= MAX_LINES) {
      skipped += 1;
      return;
    }
    written += 1;
    console.log(`[remote-screen] video ${text}${skipped > 0 ? ` skipped=${skipped}` : ''}`);
    skipped = 0;
  };

  /** number 为 0：手机没要过视频就报了原因 */
  return (number: number): VideoAttempt => {
    const startedAt = now();
    const local = new Map<string, number>();
    const remote = new Map<string, number>();
    const lookups = new Map<string, number>();
    let slowestLookup = 0;
    let waitingFor: 'offer' | 'answer' | 'ice' | 'first-frame' | 'none' = 'offer';
    let ice = 'new';
    let shown = false;
    let path: VideoPath | undefined;
    let reported = false;
    let over = false;

    const report = (result: string, end = '') => {
      const route = path ? ` via=${path.local ?? '?'}>${path.remote ?? '?'}` : '';
      const lookup = resolvesMdns ? list(lookups) : 'off';
      write(
        `attempt=${number} result=${result}${end} step=${waitingFor} ice=${ice}` +
          ` elapsedMs=${now() - startedAt} local=${list(local)} remote=${list(remote)}` +
          ` mdns=${lookup}${lookups.size > 0 ? ` mdnsMs=${slowestLookup}` : ''}` +
          ` firstFrame=${shown ? 'yes' : 'no'}${route}${path?.codec ? ` codec=${path.codec}` : ''}`
      );
    };

    return {
      number,
      offered() {
        if (waitingFor === 'offer') waitingFor = 'answer';
      },
      answered() {
        if (waitingFor === 'offer' || waitingFor === 'answer') waitingFor = 'ice';
      },
      iceState(state) {
        ice = state;
        if (!shown && (state === 'connected' || state === 'completed')) waitingFor = 'first-frame';
      },
      candidate(side, candidate) {
        add(side === 'local' ? local : remote, candidateLabel(candidate));
      },
      mdns(outcome, ms) {
        add(lookups, outcome);
        slowestLookup = Math.max(slowestLookup, ms);
      },
      firstFrame() {
        shown = true;
        waitingFor = 'none';
      },
      playing(found) {
        if (reported || over) return;
        reported = true;
        path = found;
        report('playing');
      },
      ended(by, reason = 'unknown') {
        if (over) return;
        over = true;
        const [first, ...rest] = reason.split(' ');
        const cause = word(first);
        const seen = rest.filter((item) => PHONE_DETAIL.test(item)).slice(0, 3);
        report(
          shown ? 'dropped' : 'failed',
          ` by=${by} reason=${cause}${seen.length > 0 ? ` phone=${seen.join(',')}` : ''}`
        );
      },
      stopped(reason) {
        if (over) return;
        over = true;
        if (!shown) report('stopped', ` reason=${word(reason)}`);
      },
    };
  };
}
