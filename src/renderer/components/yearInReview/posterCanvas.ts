import { formatCost, formatDurationMs, formatTokens } from '@shared/usage/format';
import type { YearInReviewOverview, YearInReviewStory } from '@shared/yearInReview/types';

export type PosterStyle = 'cinema' | 'receipt' | 'dossier';
export type PosterTheme = 'dark' | 'light';

export interface PosterRenderOptions {
  style: PosterStyle;
  theme: PosterTheme;
  overview: YearInReviewOverview;
  story: YearInReviewStory;
  hideCost: boolean;
  locale: 'en' | 'zh';
}

export const POSTER_WIDTH = 760;
export const POSTER_HEIGHT = 1020;
const POSTER_SCALE = 2;

export function maskCostText(cost: number | null, hideCost: boolean): string {
  if (hideCost) return '•••';
  return formatCost(cost);
}

const LEADING_FORBIDDEN_PUNCT = /^[。，、；：！？》」』】）”’.,;:!?)]/;

/** 英文单词、项目名、时间这类连续字符整体换行；中文逐字换行 */
const WRAP_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9._\-/#@:]*|\s+|./gsu;

export function wrapText(
  ctx: Pick<CanvasRenderingContext2D, 'measureText'>,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const width = (value: string) => ctx.measureText(value).width;
  // 比一整行还长的词只能逐字断
  const tokens = (text.match(WRAP_TOKEN_RE) ?? []).flatMap((token) =>
    width(token) > maxWidth ? Array.from(token) : [token]
  );
  const lines: string[] = [];
  let current = '';
  let truncated = false;
  for (const token of tokens) {
    if (!current && lines.length > 0) {
      // 连续避头标点（例如 `」。`）紧跟在刚折行后的空行首时，一并挂到上一行末尾
      if (LEADING_FORBIDDEN_PUNCT.test(token)) {
        lines[lines.length - 1] += token;
        continue;
      }
      if (!token.trim()) continue;
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
    }
    const next = current + token;
    if (!current || width(next) <= maxWidth) {
      current = next;
    } else if (LEADING_FORBIDDEN_PUNCT.test(token)) {
      lines.push(next);
      current = '';
    } else {
      lines.push(current.trimEnd());
      current = token.trim() ? token : '';
      if (current && lines.length >= maxLines) {
        truncated = true;
        current = '';
        break;
      }
    }
  }
  if (current) lines.push(current);
  if (truncated) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] = `${last.slice(0, Math.max(0, last.length - 1))}…`;
  }
  return lines;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawEnsoArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  strokeWidth: number,
  color: string
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = 'round';
  ctx.beginPath();
  const startAngle = Math.atan2(48.86 - 32, 38.96 - 32);
  const endAngle = Math.atan2(40.4 - 32, 48.19 - 32);
  ctx.arc(cx, cy, radius, startAngle, endAngle, false);
  ctx.stroke();
  ctx.restore();
}

/** 极细确定性纸张颗粒，让海报摆脱平涂感 */
function drawFineGrain(ctx: CanvasRenderingContext2D, w: number, h: number, color: string): void {
  ctx.save();
  ctx.fillStyle = color;
  for (let i = 0; i < 900; i++) {
    const rx = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
    const ry = Math.sin(i * 93.9898 + 17.123) * 24634.6345;
    const x = (rx - Math.floor(rx)) * w;
    const y = (ry - Math.floor(ry)) * h;
    ctx.fillRect(x, y, 1.3, 1.3);
  }
  ctx.restore();
}

/** 电影节月桂叶桂冠装饰 */
function drawLaurelWreath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: string
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.3;
  for (const side of [-1, 1] as const) {
    ctx.beginPath();
    for (let i = 0; i <= 5; i++) {
      const t = (i / 5) * Math.PI * 0.72 - Math.PI * 0.36;
      const lx = cx + side * (rx + Math.cos(t) * 14);
      const ly = cy + Math.sin(t) * ry;
      ctx.save();
      ctx.translate(lx, ly);
      ctx.rotate(side * (0.45 - i * 0.14));
      ctx.beginPath();
      ctx.ellipse(0, 0, 6.5, 2.6, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
  ctx.restore();
}

function drawMicroFootprint(
  ctx: CanvasRenderingContext2D,
  overview: YearInReviewOverview,
  x: number,
  y: number,
  width: number,
  height: number,
  accent: string,
  emptyColor: string
): void {
  const days = overview.daily;
  if (days.length === 0) return;
  const cols = Math.min(52, Math.ceil(days.length / 7));
  const rows = 7;
  const gap = 3;
  const size = Math.min(
    Math.max(4, Math.floor((width - gap * (cols - 1)) / cols)),
    Math.max(4, Math.floor((height - gap * (rows - 1)) / rows))
  );
  const actualW = cols * size + (cols - 1) * gap;
  const startX = x + Math.floor((width - actualW) / 2);
  const maxTok = Math.max(1, ...days.map((d) => d.tokens));

  for (let i = 0; i < Math.min(days.length, cols * rows); i++) {
    const col = Math.floor(i / rows);
    const row = i % rows;
    const tok = days[i].tokens;
    ctx.save();
    if (tok <= 0) {
      ctx.fillStyle = emptyColor;
    } else {
      const ratio = tok / maxTok;
      ctx.fillStyle = accent;
      ctx.globalAlpha = ratio > 0.7 ? 1 : ratio > 0.35 ? 0.65 : 0.3;
    }
    roundRect(ctx, startX + col * (size + gap), y + row * (size + gap), size, size, 1.8);
    ctx.fill();
    ctx.restore();
  }
}

function drawSerratedReceiptPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  notchY?: number
): void {
  const toothW = 14;
  const toothH = 7;
  const count = Math.floor(w / toothW);
  const step = w / count;
  const notchR = 13;
  ctx.beginPath();
  ctx.moveTo(x, y + toothH);
  for (let i = 0; i < count; i++) {
    ctx.lineTo(x + (i + 0.5) * step, y);
    ctx.lineTo(x + (i + 1) * step, y + toothH);
  }
  if (notchY !== undefined) {
    ctx.lineTo(x + w, notchY - notchR);
    ctx.arc(x + w, notchY, notchR, -Math.PI / 2, Math.PI / 2, true);
  }
  ctx.lineTo(x + w, y + h - toothH);
  for (let i = count; i > 0; i--) {
    ctx.lineTo(x + (i - 0.5) * step, y + h);
    ctx.lineTo(x + (i - 1) * step, y + h - toothH);
  }
  if (notchY !== undefined) {
    ctx.lineTo(x, notchY + notchR);
    ctx.arc(x, notchY, notchR, Math.PI / 2, -Math.PI / 2, true);
  }
  ctx.closePath();
}

/** 精致圆形双环印章 */
function drawCircularSeal(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  topLabel: string,
  bottomLabel: string,
  color: string
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.2);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.78;

  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.arc(0, 0, radius - 4.5, 0, Math.PI * 2);
  ctx.stroke();

  drawEnsoArc(ctx, 0, 0, 8, 2.1, color);

  ctx.textAlign = 'center';
  ctx.font = '700 6.8px "JetBrains Mono", monospace';
  ctx.fillText(topLabel, 0, -radius + 17);
  ctx.font = '700 6.8px "JetBrains Mono", monospace';
  ctx.fillText(bottomLabel, 0, radius - 11);
  ctx.restore();
}

/** 24 小时圆形作息星盘（用于观察档案海报） */
function drawPolarRhythmDial(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  hourlyMessages: readonly number[],
  latestLabel: string,
  ink: string,
  muted: string,
  hairline: string,
  nightColor: string,
  dayColor: string
): void {
  const innerR = 40;
  const maxBar = 38;
  const maxVal = Math.max(1, ...hourlyMessages);

  ctx.save();
  // 外刻度参考环
  ctx.strokeStyle = hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, innerR + maxBar + 6, 0, Math.PI * 2);
  ctx.stroke();

  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.arc(cx, cy, innerR + maxBar * 0.52, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(cx, cy, innerR - 3, 0, Math.PI * 2);
  ctx.stroke();

  // 24 根放射状小时能量柱（00 点在正上方）
  for (let h = 0; h < 24; h++) {
    const angle = (h / 24) * Math.PI * 2 - Math.PI / 2;
    const val = hourlyMessages[h] ?? 0;
    const len = val > 0 ? Math.max(6, (val / maxVal) * maxBar) : 3;
    const isNight = h >= 22 || h < 5;

    ctx.strokeStyle = isNight ? nightColor : dayColor;
    ctx.lineWidth = isNight && val > 0 ? 4.4 : 3.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * innerR, cy + Math.sin(angle) * innerR);
    ctx.lineTo(cx + Math.cos(angle) * (innerR + len), cy + Math.sin(angle) * (innerR + len));
    ctx.stroke();
  }

  // 四方位时钟数字
  ctx.fillStyle = muted;
  ctx.font = '600 10px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('00', cx, cy - innerR - maxBar - 16);
  ctx.fillText('12', cx, cy + innerR + maxBar + 16);
  ctx.fillText('06', cx + innerR + maxBar + 18, cy);
  ctx.fillText('18', cx - innerR - maxBar - 18, cy);

  // 中心最晚亮灯时间
  ctx.fillStyle = muted;
  ctx.font = '600 9px "JetBrains Mono", monospace';
  ctx.fillText('LATEST', cx, cy - 10);
  ctx.fillStyle = ink;
  ctx.font = '700 18px "JetBrains Mono", monospace';
  ctx.fillText(latestLabel || '—', cx, cy + 9);
  ctx.restore();
}

/**
 * 单一事实源：弹窗内预览与复制/保存 PNG 渲染同一块高清 Canvas，100% 像素一致。
 */
export function drawPosterOnCanvas(canvas: HTMLCanvasElement, opts: PosterRenderOptions): void {
  const width = POSTER_WIDTH;
  const height = POSTER_HEIGHT;
  if (canvas.width !== width * POSTER_SCALE || canvas.height !== height * POSTER_SCALE) {
    canvas.width = width * POSTER_SCALE;
    canvas.height = height * POSTER_SCALE;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.setTransform(POSTER_SCALE, 0, 0, POSTER_SCALE, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const zh = opts.locale === 'zh';
  const dark = opts.theme === 'dark';

  const bg = dark ? '#0d0d12' : '#f6f3ec';
  const card = dark ? '#16161f' : '#ffffff';
  const ink = dark ? '#f4f3f8' : '#19181f';
  const muted = dark ? '#9a96ab' : '#6c687a';
  const hairline = dark ? 'rgba(244,243,248,0.12)' : 'rgba(25,24,31,0.11)';
  const accent = dark ? '#b19dff' : '#5e42e6';
  const gold = dark ? '#f0c377' : '#b87a1e';
  const emerald = dark ? '#4ade80' : '#15803d';

  const sans =
    '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif';
  const serif = '"Georgia", "Songti SC", "STSong", "Noto Serif CJK SC", serif';
  const mono = '"JetBrains Mono", "SF Mono", "Menlo", monospace';

  const topProject = opts.overview.byProject[0]?.project || 'workspace';
  const costText = maskCostText(opts.overview.totals.cost, opts.hideCost);
  const cachePct = Math.round(opts.overview.cacheHitRate * 100);
  const savedText = opts.hideCost
    ? '•••'
    : opts.overview.cacheSavedCost !== null
      ? `-${formatCost(opts.overview.cacheSavedCost)}`
      : `${cachePct}%`;

  if (opts.style === 'cinema') {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 电影暗房聚光灯 + 暖色边光
    const spot = ctx.createRadialGradient(width * 0.5, 220, 20, width * 0.5, 240, 480);
    spot.addColorStop(0, dark ? 'rgba(177,157,255,0.22)' : 'rgba(94,66,230,0.11)');
    spot.addColorStop(0.55, dark ? 'rgba(240,195,119,0.06)' : 'rgba(184,122,30,0.04)');
    spot.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, width, height);

    drawFineGrain(ctx, width, height, dark ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.03)');

    // 胶片齿孔暗纹（左右边缘）
    ctx.save();
    ctx.fillStyle = hairline;
    for (let sy = 56; sy < height - 56; sy += 34) {
      roundRect(ctx, 16, sy, 8, 16, 2);
      ctx.fill();
      roundRect(ctx, width - 24, sy, 8, 16, 2);
      ctx.fill();
    }
    ctx.restore();

    // 精致双层线框
    roundRect(ctx, 42, 34, width - 84, height - 68, 20);
    ctx.strokeStyle = hairline;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // 顶部厂标
    drawEnsoArc(ctx, 88, 86, 11, 3.2, gold);
    ctx.textAlign = 'left';
    ctx.fillStyle = ink;
    ctx.font = `600 14px ${mono}`;
    ctx.fillText('ENSO PICTURES', 110, 91);

    ctx.textAlign = 'right';
    ctx.fillStyle = muted;
    ctx.font = `500 13px ${mono}`;
    ctx.fillText(`OFFICIAL SELECTION · ${opts.overview.year}`, width - 78, 91);

    // 月桂桂冠 + 年份徽章
    drawLaurelWreath(ctx, width / 2, 164, 72, 24, gold);
    ctx.textAlign = 'center';
    ctx.fillStyle = gold;
    ctx.font = `700 13px ${mono}`;
    ctx.fillText(`ANNUAL EDITION`, width / 2, 160);
    ctx.font = `700 17px ${mono}`;
    ctx.fillText(String(opts.overview.year), width / 2, 181);

    // 原话影评引语
    const quote = opts.story.memorableQuotes[0]?.quote ?? opts.overview.firstMessage?.text ?? '';
    if (quote) {
      ctx.fillStyle = muted;
      ctx.font = `italic 18px ${serif}`;
      const qLines = wrapText(ctx, `“${quote}”`, width - 210, 2);
      qLines.forEach((line, i) => {
        ctx.fillText(line, width / 2, 232 + i * 26);
      });
    }

    // 中部电影大片名
    ctx.strokeStyle = hairline;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(96, 294);
    ctx.lineTo(width - 96, 294);
    ctx.stroke();

    ctx.fillStyle = ink;
    ctx.font = `700 48px ${serif}`;
    const titleLines = wrapText(ctx, opts.story.movieTitle, width - 160, 2);
    titleLines.forEach((line, i) => {
      ctx.fillText(line, width / 2, 366 + i * 60);
    });

    ctx.fillStyle = muted;
    ctx.font = `400 17px ${sans}`;
    const subLine = wrapText(ctx, opts.story.movieSubtitle, width - 180, 1)[0] ?? '';
    ctx.fillText(subLine, width / 2, titleLines.length > 1 ? 470 : 426);

    ctx.beginPath();
    ctx.moveTo(96, 502);
    ctx.lineTo(width - 96, 502);
    ctx.stroke();

    // 三幕剧提纲
    ctx.textAlign = 'left';
    let y = 550;
    opts.story.chapters.slice(0, 3).forEach((ch, idx) => {
      ctx.fillStyle = gold;
      ctx.font = `700 12px ${mono}`;
      ctx.fillText(`ACT 0${idx + 1}`, 92, y);

      ctx.fillStyle = ink;
      ctx.font = `600 18px ${sans}`;
      ctx.fillText(wrapText(ctx, ch.title, width - 270, 1)[0] ?? ch.title, 174, y);

      ctx.fillStyle = muted;
      ctx.font = `400 14px ${sans}`;
      ctx.fillText(wrapText(ctx, ch.summary, width - 270, 1)[0] ?? '', 174, y + 23);
      y += 62;
    });

    // 微缩 365 天光带
    drawMicroFootprint(
      ctx,
      opts.overview,
      92,
      746,
      width - 184,
      68,
      accent,
      dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)'
    );

    // 底部演职员表卡（用 Enso AI，不写模型名）
    roundRect(ctx, 78, 834, width - 156, 114, 16);
    ctx.fillStyle = card;
    ctx.fill();
    ctx.strokeStyle = hairline;
    ctx.stroke();

    const metaCols: Array<[string, string]> = [
      [zh ? '联合主创' : 'FEATURING', zh ? '你 × Enso AI' : 'YOU × ENSO AI'],
      [zh ? '主力仓库' : 'LOCATION', topProject],
      [
        zh ? '年度片长' : 'RUNTIME',
        `${opts.overview.activeDays}${zh ? ' 天' : 'd'} · ${formatDurationMs(opts.overview.totals.activeMs)}`,
      ],
      [zh ? '算力票房' : 'VOLUME', `${formatTokens(opts.overview.totals.tokens)} · ${costText}`],
    ];
    metaCols.forEach(([k, v], i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const bx = 108 + col * 292;
      const by = 868 + row * 46;
      ctx.textAlign = 'left';
      ctx.fillStyle = muted;
      ctx.font = `500 12px ${mono}`;
      ctx.fillText(k, bx, by);
      ctx.fillStyle = ink;
      ctx.font = `600 15px ${mono}`;
      ctx.fillText(v.slice(0, 24), bx, by + 20);
    });
  } else if (opts.style === 'receipt') {
    // 精品热敏代码小票：透明底 + 全幅锯齿票纸，无外层灰壳
    const paperBg = dark ? '#16171d' : '#fcfbf8';
    const rInk = dark ? '#f3f0e8' : '#18171c';
    const rMuted = dark ? '#908c85' : '#736e68';
    const rRule = dark ? 'rgba(243,240,232,0.15)' : 'rgba(24,23,28,0.13)';
    const sealRed = dark ? '#e86c66' : '#c63b37';

    const rx = 2;
    const ry = 2;
    const rw = width - 4;
    const rh = height - 4;
    const notchY = 524;

    ctx.save();
    drawSerratedReceiptPath(ctx, rx, ry, rw, rh, notchY);
    ctx.fillStyle = paperBg;
    ctx.fill();
    ctx.strokeStyle = rRule;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.clip();
    drawFineGrain(ctx, width, height, dark ? 'rgba(255,255,255,0.025)' : 'rgba(24,20,16,0.025)');
    ctx.restore();

    // 右上角朱红圆形验讫章
    drawCircularSeal(
      ctx,
      rx + rw - 84,
      ry + 82,
      38,
      `ENSO ${opts.overview.year}`,
      'VERIFIED',
      sealRed
    );

    // 店招头部
    drawEnsoArc(ctx, width / 2, ry + 58, 16, 3.8, rInk);
    ctx.textAlign = 'center';
    ctx.fillStyle = rInk;
    ctx.font = `700 24px ${mono}`;
    ctx.fillText(`E N S O   C O D E`, width / 2, ry + 106);
    ctx.fillStyle = rMuted;
    ctx.font = `500 13px ${mono}`;
    ctx.fillText(
      zh
        ? `年度开发账单 · ARCHIVE #${opts.overview.year}`
        : `ANNUAL DEV RECEIPT · ARCHIVE #${opts.overview.year}`,
      width / 2,
      ry + 132
    );

    const leftX = rx + 54;
    const rightX = rx + rw - 54;

    const drawDoubleRule = (dy: number) => {
      ctx.save();
      ctx.strokeStyle = rRule;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(leftX, dy);
      ctx.lineTo(rightX, dy);
      ctx.moveTo(leftX, dy + 4);
      ctx.lineTo(rightX, dy + 4);
      ctx.stroke();
      ctx.restore();
    };

    const drawDashRule = (dy: number, pad = 0) => {
      ctx.save();
      ctx.setLineDash([4, 5]);
      ctx.strokeStyle = rRule;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(leftX + pad, dy);
      ctx.lineTo(rightX - pad, dy);
      ctx.stroke();
      ctx.restore();
    };

    drawDoubleRule(ry + 154);

    // 小票元信息行
    ctx.textAlign = 'left';
    ctx.fillStyle = rMuted;
    ctx.font = `500 12px ${mono}`;
    ctx.fillText(`CLERK: ENSO AI`, leftX, ry + 182);
    ctx.textAlign = 'right';
    ctx.fillText(
      zh
        ? `${opts.overview.totals.sessions} 个会话 · ${opts.overview.activeDays} 天`
        : `${opts.overview.totals.sessions} SESSIONS · ${opts.overview.activeDays}D`,
      rightX,
      ry + 182
    );

    drawDashRule(ry + 198);

    // 5 条特色消费明细（带真实热敏引导点线）
    let y = ry + 242;
    opts.story.posterReceiptLines.slice(0, 5).forEach((row) => {
      const label = wrapText(ctx, row.label, 380, 1)[0] ?? row.label;
      const val = row.value.slice(0, 18);

      ctx.textAlign = 'left';
      ctx.fillStyle = rInk;
      ctx.font = `500 17px ${sans}`;
      ctx.fillText(label, leftX, y);
      const labelW = ctx.measureText(label).width;

      ctx.textAlign = 'right';
      ctx.fillStyle = rInk;
      ctx.font = `600 16px ${mono}`;
      ctx.fillText(val, rightX, y);
      const valW = ctx.measureText(val).width;

      // 中间点线
      const dotStart = leftX + labelW + 12;
      const dotEnd = rightX - valW - 12;
      if (dotEnd > dotStart + 14) {
        ctx.save();
        ctx.setLineDash([2, 6]);
        ctx.strokeStyle = rRule;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(dotStart, y - 3);
        ctx.lineTo(dotEnd, y - 3);
        ctx.stroke();
        ctx.restore();
      }
      y += 49;
    });

    // 侧边半圆缺口处虚线撕裂线
    drawDashRule(notchY, -28);

    // 合计区
    let sy = notchY + 46;
    const summaryRows: Array<[string, string, string]> = [
      [
        zh ? '全年专注时长' : 'ACTIVE TIME',
        `${opts.overview.activeDays}${zh ? ' 天' : 'd'} · ${formatDurationMs(opts.overview.totals.activeMs)}`,
        rInk,
      ],
      [zh ? '累计 TOKENS' : 'TOTAL TOKENS', formatTokens(opts.overview.totals.tokens), rInk],
      [zh ? '缓存精算折扣' : 'CACHE SAVINGS', savedText, emerald],
    ];
    summaryRows.forEach(([k, v, color]) => {
      ctx.textAlign = 'left';
      ctx.fillStyle = rMuted;
      ctx.font = `500 14.5px ${mono}`;
      ctx.fillText(k, leftX, sy);
      ctx.textAlign = 'right';
      ctx.fillStyle = color;
      ctx.font = `600 15.5px ${mono}`;
      ctx.fillText(v, rightX, sy);
      sy += 36;
    });

    // 粗实线 + 醒目总计
    ctx.strokeStyle = rInk;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(leftX, sy - 10);
    ctx.lineTo(rightX, sy - 10);
    ctx.stroke();

    sy += 28;
    ctx.textAlign = 'left';
    ctx.fillStyle = rInk;
    ctx.font = `700 18px ${mono}`;
    ctx.fillText(zh ? '估算总计 · TOTAL' : 'EST. TOTAL', leftX, sy);
    ctx.textAlign = 'right';
    ctx.font = `700 28px ${mono}`;
    ctx.fillText(costText, rightX, sy + 2);

    // 简洁杂志横线寄语区
    const noteTop = sy + 30;
    drawDashRule(noteTop);

    drawEnsoArc(ctx, leftX + 8, noteTop + 28, 7, 2.2, sealRed);
    ctx.textAlign = 'left';
    ctx.fillStyle = rMuted;
    ctx.font = `600 12px ${mono}`;
    ctx.fillText(zh ? 'ENSO AI · 小票附言' : 'ENSO AI · RECEIPT NOTE', leftX + 24, noteTop + 32);

    ctx.fillStyle = rInk;
    ctx.font = `400 15.5px ${serif}`;
    const noteLines = wrapText(ctx, opts.story.closingLetter, rightX - leftX, 4);
    noteLines.forEach((line, i) => {
      ctx.fillText(line, leftX, noteTop + 62 + i * 25);
    });

    // 底部满宽精细条形码 + 序列号
    const barY = ry + rh - 108;
    const bars = [
      2, 1, 3, 1, 1, 2, 4, 1, 2, 1, 3, 2, 1, 1, 3, 1, 2, 4, 1, 2, 1, 3, 1, 2, 2, 1, 3, 1, 2, 1, 4,
      1, 2, 1, 3, 2, 1, 2,
    ];
    const totalUnits = bars.reduce((a, b) => a + b, 0);
    const barMaxW = rightX - leftX - 48;
    const unitW = barMaxW / (totalUnits + bars.length * 0.9);
    let bx = width / 2 - barMaxW / 2;
    ctx.fillStyle = rInk;
    ctx.save();
    ctx.globalAlpha = 0.86;
    for (let i = 0; i < bars.length; i++) {
      const bw = bars[i] * unitW;
      if (i % 2 === 0) ctx.fillRect(bx, barY, Math.max(1.5, bw), 46);
      bx += bw + unitW * 0.9;
    }
    ctx.restore();

    ctx.textAlign = 'center';
    ctx.fillStyle = rMuted;
    ctx.font = `500 12px ${mono}`;
    ctx.fillText(
      `${opts.overview.year}   ${String(opts.overview.activeDays).padStart(4, '0')}   ${String(opts.overview.totals.sessions).padStart(4, '0')}   THANK YOU FOR BUILDING`,
      width / 2,
      ry + rh - 40
    );
  } else {
    // 瑞士网格策展人物档案：满幅暖白/深墨图版纸面，无外层灰壳
    const plateBg = dark ? '#12131a' : '#fbf9f4';
    const dInk = dark ? '#f2efe8' : '#16161a';
    const dMuted = dark ? '#96929e' : '#6c6864';
    const dRule = dark ? 'rgba(242,239,232,0.14)' : 'rgba(22,22,26,0.13)';
    const crimson = dark ? '#e6727e' : '#c43b48';
    const brass = dark ? '#e3bc78' : '#9a6e28';

    ctx.fillStyle = plateBg;
    ctx.fillRect(0, 0, width, height);
    drawFineGrain(ctx, width, height, dark ? 'rgba(255,255,255,0.03)' : 'rgba(22,22,26,0.025)');

    const lx = 48;
    const rxEdge = width - 48;
    const contentW = rxEdge - lx;

    // 刊头栏
    drawEnsoArc(ctx, lx + 9, 64, 8, 2.4, crimson);
    ctx.textAlign = 'left';
    ctx.fillStyle = dInk;
    ctx.font = `700 13px ${mono}`;
    ctx.fillText('ENSO ARCHIVE', lx + 26, 68);

    ctx.textAlign = 'center';
    ctx.fillStyle = dMuted;
    ctx.font = `500 12px ${mono}`;
    ctx.fillText(zh ? '年度开发者观察图版' : 'DEVELOPER FIELD DOSSIER', width / 2, 68);

    ctx.textAlign = 'right';
    ctx.fillStyle = dMuted;
    ctx.font = `600 12.5px ${mono}`;
    ctx.fillText(`VOL. ${opts.overview.year} · NO. 01`, rxEdge, 68);

    // 刊头双横线
    ctx.strokeStyle = dInk;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(lx, 84);
    ctx.lineTo(rxEdge, 84);
    ctx.stroke();
    ctx.strokeStyle = dRule;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(lx, 88);
    ctx.lineTo(rxEdge, 88);
    ctx.stroke();

    // 顶部左右分栏：左侧人物志主标题，右侧 24H 圆形作息星盘
    const splitX = lx + 394;
    const heroTop = 112;
    const heroBottom = 362;

    ctx.strokeStyle = dRule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(splitX, heroTop - 8);
    ctx.lineTo(splitX, heroBottom);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = crimson;
    ctx.font = `700 12px ${mono}`;
    ctx.fillText(
      zh ? `档案主理人 · ${opts.overview.year}` : `SUBJECT PROFILE · ${opts.overview.year}`,
      lx,
      heroTop + 14
    );

    ctx.fillStyle = dInk;
    ctx.font = `700 36px ${serif}`;
    const heroTitleLines = wrapText(ctx, opts.story.movieTitle, 366, 2);
    heroTitleLines.forEach((line, i) => {
      ctx.fillText(line, lx, heroTop + 62 + i * 46);
    });

    ctx.fillStyle = dMuted;
    ctx.font = `400 15px ${sans}`;
    const subLines = wrapText(ctx, opts.story.movieSubtitle, 366, 2);
    const subStartY = heroTop + (heroTitleLines.length > 1 ? 132 : 96);
    subLines.forEach((line, i) => {
      ctx.fillText(line, lx, subStartY + i * 24);
    });

    // 左侧底部 3 组精简指标
    const metricY = heroBottom - 46;
    const miniMetrics: Array<[string, string]> = [
      [zh ? '活跃天' : 'ACTIVE', `${opts.overview.activeDays}${zh ? ' 天' : 'd'}`],
      [zh ? '会话数' : 'SESSIONS', String(opts.overview.totals.sessions)],
      [zh ? '主力仓' : 'REPO', topProject.slice(0, 14)],
    ];
    miniMetrics.forEach(([k, v], i) => {
      const mx = lx + i * 124;
      ctx.fillStyle = dMuted;
      ctx.font = `500 11px ${mono}`;
      ctx.fillText(k, mx, metricY);
      ctx.fillStyle = dInk;
      ctx.font = `700 16px ${mono}`;
      ctx.fillText(v, mx, metricY + 22);
    });

    // 右侧：24 小时圆形作息星盘
    const dialCx = splitX + (rxEdge - splitX) / 2;
    const dialCy = heroTop + 110;
    drawPolarRhythmDial(
      ctx,
      dialCx,
      dialCy,
      opts.overview.hourlyMessages,
      opts.overview.latestNight?.hourLabel ?? '—',
      dInk,
      dMuted,
      dRule,
      crimson,
      dark ? 'rgba(242,239,232,0.34)' : 'rgba(22,22,26,0.28)'
    );
    ctx.textAlign = 'center';
    ctx.fillStyle = dMuted;
    ctx.font = `600 11px ${mono}`;
    ctx.fillText(zh ? '24H 昼夜节律星盘' : '24H CIRCADIAN DIAL', dialCx, heroBottom - 12);

    // 观察编目表头
    const tableTop = heroBottom + 20;
    ctx.strokeStyle = dInk;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(lx, tableTop);
    ctx.lineTo(rxEdge, tableTop);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = dMuted;
    ctx.font = `700 11.5px ${mono}`;
    ctx.fillText(zh ? '核心观察记录' : 'FIELD OBSERVATIONS', lx, tableTop + 24);
    ctx.textAlign = 'right';
    ctx.fillText(
      zh
        ? `${opts.overview.totals.sessions.toLocaleString()} 个会话`
        : 'CURATED FROM LOCAL ARCHIVE',
      rxEdge,
      tableTop + 24
    );

    // 3 行瑞士网格编目
    let rowY = tableTop + 38;
    const rowH = 92;
    opts.story.posterDossierRows.slice(0, 3).forEach((row, idx) => {
      ctx.strokeStyle = dRule;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(lx, rowY);
      ctx.lineTo(rxEdge, rowY);
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.fillStyle = idx === 0 ? crimson : idx === 1 ? brass : dMuted;
      ctx.font = `700 24px ${mono}`;
      ctx.fillText(`0${idx + 1}`, lx, rowY + 44);

      ctx.fillStyle = dMuted;
      ctx.font = `600 12px ${mono}`;
      ctx.fillText(row.label.toUpperCase(), lx + 60, rowY + 28);

      ctx.fillStyle = dInk;
      ctx.font = `500 17px ${sans}`;
      const obsLines = wrapText(ctx, row.value, contentW - 64, 2);
      obsLines.forEach((line, li) => {
        ctx.fillText(line, lx + 60, rowY + 56 + li * 24);
      });

      rowY += rowH;
    });

    // 底部结案陈词 + 圆形档案印章
    ctx.strokeStyle = dInk;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(lx, rowY + 8);
    ctx.lineTo(rxEdge, rowY + 8);
    ctx.stroke();

    const noteY = rowY + 38;
    drawEnsoArc(ctx, lx + 8, noteY - 2, 7.5, 2.2, crimson);
    ctx.textAlign = 'left';
    ctx.fillStyle = crimson;
    ctx.font = `700 12px ${mono}`;
    ctx.fillText(zh ? 'ENSO AI · 结案评注' : 'ENSO AI · CLOSING NOTE', lx + 26, noteY + 2);

    ctx.fillStyle = dInk;
    ctx.font = `400 16.5px ${serif}`;
    const letterLines = wrapText(ctx, opts.story.closingLetter, contentW - 128, 5);
    letterLines.forEach((line, li) => {
      ctx.fillText(line, lx, noteY + 36 + li * 27);
    });

    // 右下角圆形归档印章
    drawCircularSeal(
      ctx,
      rxEdge - 46,
      height - 134,
      40,
      'ARCHIVED',
      `ENSO ${opts.overview.year}`,
      brass
    );

    // 底部版权与算力页脚
    const footY = height - 56;
    ctx.strokeStyle = dRule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(lx, footY - 24);
    ctx.lineTo(rxEdge, footY - 24);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = dMuted;
    ctx.font = `500 13px ${mono}`;
    ctx.fillText(
      `${zh ? '你 × ENSO AI' : 'YOU × ENSO AI'} · ${formatDurationMs(opts.overview.totals.activeMs)}`,
      lx,
      footY
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = dInk;
    ctx.font = `600 13px ${mono}`;
    ctx.fillText(`${formatTokens(opts.overview.totals.tokens)} · ${costText}`, rxEdge, footY);
  }

  ctx.restore();
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to export PNG'));
    }, 'image/png');
  });
}
