import {
  type ArtifactParamValue,
  extractArtifactParams,
  formatParamCssValue,
} from '@shared/artifactParams';
import {
  ARTIFACT_SOURCE_ATTR,
  injectArtifactSourceOffsets,
  lineNumberAtOffset,
} from '@shared/artifactSource';
import {
  parseSandboxImageReply,
  type SandboxImageFormat,
  type SandboxImageReply,
  scriptSafeJson,
  type VizTheme,
  vizExportRuntime,
} from '../chat/htmlViz';
import { sanitizeVizSvg } from '../chat/htmlVizExport';

export const ARTIFACT_HTML_SHELL = 'artifact-html.html';
export const ARTIFACT_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src 'none'";

/** 解析宿主与外层沙箱壳之间的 postMessage origin；Electron file:// 页面的 location.origin 为 "file://"，但跨 iframe 消息的 event.origin 为 "null"，需回退到 "*"（仍由 event.source 校验来源） */
export function resolveArtifactShellOrigin(origin: string | null | undefined): string {
  const value = origin?.trim();
  if (!value || value === 'null' || /^file:/i.test(value)) return '*';
  return value;
}

export type ArtifactThemeTokens = Record<string, string>;

const THEME_TOKENS: Record<VizTheme, ArtifactThemeTokens> = {
  light: {
    '--background': '#f8f8fa',
    '--content': '#ffffff',
    '--card': '#ffffff',
    '--sidebar': '#f3f3f6',
    '--muted': '#efeff4',
    '--border': '#dcdbe3',
    '--card-border': '#e4e3eb',
    '--foreground': '#1d1c23',
    '--muted-foreground': '#5a5966',
    '--placeholder': '#858494',
    '--code-foreground': '#2d2b38',
    '--primary': '#5b4bd5',
    '--primary-foreground': '#ffffff',
    '--secondary': '#ecebf5',
    '--secondary-foreground': '#262436',
    '--accent': '#ecebf5',
    '--link': '#4b3cc4',
    '--success': '#15803d',
    '--warning': '#b45309',
    '--error': '#dc2626',
    '--chart-1': '#5b4bd5',
    '--chart-2': '#0b7f72',
    '--chart-3': '#d97706',
    '--chart-4': '#db2777',
    '--chart-5': '#2563eb',
    '--chart-6': '#059669',
    '--enso-viz-bg': '#f8f8fa',
    '--enso-viz-surface': '#ffffff',
    '--enso-viz-fg': '#1d1c23',
    '--enso-viz-muted': '#5a5966',
    '--enso-viz-border': '#dcdbe3',
    '--enso-viz-accent': '#5b4bd5',
    '--enso-viz-accent2': '#0b7f72',
    '--enso-viz-grid': '#e7e6ec',
  },
  dark: {
    '--background': '#18181c',
    '--content': '#1e1e23',
    '--card': '#232329',
    '--sidebar': '#1b1b20',
    '--muted': '#2a2a32',
    '--border': '#383842',
    '--card-border': '#32323c',
    '--foreground': '#ececf1',
    '--muted-foreground': '#a6a5b2',
    '--placeholder': '#767584',
    '--code-foreground': '#e2e1ea',
    '--primary': '#9487ff',
    '--primary-foreground': '#14131c',
    '--secondary': '#2d2c3a',
    '--secondary-foreground': '#e6e5f0',
    '--accent': '#2d2c3a',
    '--link': '#a89cff',
    '--success': '#4ade80',
    '--warning': '#fbbf24',
    '--error': '#f87171',
    '--chart-1': '#9487ff',
    '--chart-2': '#3ccbb5',
    '--chart-3': '#fbbf24',
    '--chart-4': '#f472b6',
    '--chart-5': '#60a5fa',
    '--chart-6': '#34d399',
    '--enso-viz-bg': '#18181c',
    '--enso-viz-surface': '#232329',
    '--enso-viz-fg': '#ececf1',
    '--enso-viz-muted': '#a6a5b2',
    '--enso-viz-border': '#383842',
    '--enso-viz-accent': '#9487ff',
    '--enso-viz-accent2': '#3ccbb5',
    '--enso-viz-grid': '#2f2f36',
  },
};

export function artifactThemeTokens(theme: VizTheme): ArtifactThemeTokens {
  return THEME_TOKENS[theme];
}

export function artifactThemeMessage(theme: VizTheme) {
  return {
    type: 'enso-artifact-theme' as const,
    theme,
    tokens: THEME_TOKENS[theme],
  };
}

export type ArtifactImageFormat = SandboxImageFormat;
export type ArtifactImageReply = SandboxImageReply<'enso-artifact-image'>;

/** 宿主 → 产物沙箱：导出当前渲染态为 PNG 或自包含 SVG */
export function artifactSaveImageMessage(id: number, format: ArtifactImageFormat = 'png') {
  return { type: 'enso-artifact-save-image' as const, id, format };
}

export function parseArtifactImageReply(data: unknown): ArtifactImageReply | null {
  return parseSandboxImageReply(data, 'enso-artifact-image');
}

/** 基于产物相对路径生成安全的导出文件名（如 dashboard.html → dashboard.png / dashboard.svg） */
export function artifactImageExportFileName(relPath: string, ext: ArtifactImageFormat): string {
  const base = relPath.split(/[\\/]/).pop() ?? '';
  const withoutExt = base.replace(/\.[^.]+$/, '');
  const noCtrl = Array.from(withoutExt, (ch) => (ch.charCodeAt(0) < 32 ? '-' : ch)).join('');
  const safe = noCtrl
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return `${safe || 'artifact'}.${ext}`;
}

export type ArtifactImageExportResult =
  | { kind: 'png' }
  | { kind: 'svg'; fallback: boolean; reason: string }
  | { kind: 'failed' };

let artifactExportSeq = 0;

export interface ArtifactImageExportDeps {
  format: ArtifactImageFormat;
  relPath: string;
  request: (id: number, format: ArtifactImageFormat) => Promise<ArtifactImageReply>;
  download: (data: Blob | string, fileName: string) => void;
}

/** fail-quiet：导出 HTML 产物当前主题与参数状态为 PNG 或经宿主清洗的自包含 SVG */
export async function exportArtifactHtmlImage(
  deps: ArtifactImageExportDeps
): Promise<ArtifactImageExportResult> {
  let reply: ArtifactImageReply;
  try {
    reply = await deps.request(++artifactExportSeq, deps.format);
  } catch {
    return { kind: 'failed' };
  }
  try {
    if (reply.kind === 'png' && deps.format === 'png') {
      deps.download(reply.dataUrl, artifactImageExportFileName(deps.relPath, 'png'));
      return { kind: 'png' };
    }
    if (reply.kind === 'svg') {
      // 沙箱内层不可信：SVG 落盘前必须在宿主侧剥离脚本、外链与事件属性
      const cleaned = sanitizeVizSvg(reply.svg);
      if (cleaned === null) return { kind: 'failed' };
      deps.download(
        new Blob([cleaned], { type: 'image/svg+xml' }),
        artifactImageExportFileName(deps.relPath, 'svg')
      );
      return { kind: 'svg', fallback: deps.format === 'png', reason: reply.reason };
    }
  } catch {
    return { kind: 'failed' };
  }
  return { kind: 'failed' };
}

/** 离线内置实用样式表（兼容常用 Tailwind 布局/间距/排版/圆角/语义色工具类，零外网依赖） */
const OFFLINE_UTILITY_CSS = [
  '*,*::before,*::after{box-sizing:border-box}',
  'html,body{margin:0;padding:0;background:transparent;color:var(--foreground);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}',
  'img,svg,canvas,video{max-width:100%}',
  'button,input,select,textarea{font:inherit;color:inherit}',
  'table{border-collapse:collapse;width:100%}',
  'th,td{padding:8px 10px;border-bottom:1px solid var(--border);text-align:left}',
  'th{font-size:12px;font-weight:600;color:var(--muted-foreground)}',
  'code,pre,.font-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}',
  '.block{display:block}.inline-block{display:inline-block}.inline-flex{display:inline-flex}.flex{display:flex}.grid{display:grid}.hidden{display:none}',
  '.flex-col{flex-direction:column}.flex-row{flex-direction:row}.flex-wrap{flex-wrap:wrap}.flex-1{flex:1 1 0%}.shrink-0{flex-shrink:0}',
  '.items-center{align-items:center}.items-start{align-items:flex-start}.items-end{align-items:flex-end}.items-baseline{align-items:baseline}',
  '.justify-between{justify-content:space-between}.justify-center{justify-content:center}.justify-end{justify-content:flex-end}',
  '.grid-cols-1{grid-template-columns:repeat(1,minmax(0,1fr))}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}',
  '@media(min-width:640px){.sm\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.sm\\:grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.sm\\:flex-row{flex-direction:row}}',
  '@media(min-width:768px){.md\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.md\\:grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.md\\:grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}}',
  '.gap-1{gap:4px}.gap-1\\.5{gap:6px}.gap-2{gap:8px}.gap-3{gap:12px}.gap-4{gap:16px}.gap-5{gap:20px}.gap-6{gap:24px}',
  '.space-y-1>*+*{margin-top:4px}.space-y-2>*+*{margin-top:8px}.space-y-3>*+*{margin-top:12px}.space-y-4>*+*{margin-top:16px}.space-y-6>*+*{margin-top:24px}',
  '.p-0{padding:0}.p-1{padding:4px}.p-2{padding:8px}.p-3{padding:12px}.p-4{padding:16px}.p-5{padding:20px}.p-6{padding:24px}',
  '.px-2{padding-left:8px;padding-right:8px}.px-3{padding-left:12px;padding-right:12px}.px-4{padding-left:16px;padding-right:16px}.px-6{padding-left:24px;padding-right:24px}',
  '.py-1{padding-top:4px;padding-bottom:4px}.py-1\\.5{padding-top:6px;padding-bottom:6px}.py-2{padding-top:8px;padding-bottom:8px}.py-3{padding-top:12px;padding-bottom:12px}.py-4{padding-top:16px;padding-bottom:16px}',
  '.m-0{margin:0}.mx-auto{margin-left:auto;margin-right:auto}.mt-1{margin-top:4px}.mt-2{margin-top:8px}.mt-3{margin-top:12px}.mt-4{margin-top:16px}.mb-1{margin-bottom:4px}.mb-2{margin-bottom:8px}.mb-3{margin-bottom:12px}.mb-4{margin-bottom:16px}',
  '.w-full{width:100%}.h-full{height:100%}.min-w-0{min-width:0}.max-w-3xl{max-width:768px}.max-w-4xl{max-width:896px}.max-w-5xl{max-width:1024px}.max-w-6xl{max-width:1152px}',
  '.overflow-hidden{overflow:hidden}.overflow-x-auto{overflow-x:auto}.overflow-y-auto{overflow-y:auto}.relative{position:relative}.truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.text-xs{font-size:12px;line-height:1.4}.text-sm{font-size:13px;line-height:1.5}.text-base{font-size:14px;line-height:1.55}.text-lg{font-size:16px;line-height:1.45}.text-xl{font-size:20px;line-height:1.3}.text-2xl{font-size:24px;line-height:1.25}.text-3xl{font-size:30px;line-height:1.2}',
  '.font-normal{font-weight:400}.font-medium{font-weight:500}.font-semibold{font-weight:600}.font-bold{font-weight:700}.tabular-nums{font-variant-numeric:tabular-nums}.text-center{text-align:center}.text-right{text-align:right}.uppercase{text-transform:uppercase}.tracking-wide{letter-spacing:0.04em}',
  '.rounded{border-radius:6px}.rounded-md{border-radius:8px}.rounded-lg{border-radius:10px}.rounded-xl{border-radius:12px}.rounded-2xl{border-radius:16px}.rounded-full{border-radius:9999px}',
  '.border{border:1px solid var(--border)}.border-t{border-top:1px solid var(--border)}.border-b{border-bottom:1px solid var(--border)}.border-l{border-left:1px solid var(--border)}',
  '.shadow-xs{box-shadow:0 1px 2px rgba(0,0,0,.05)}.shadow-sm{box-shadow:0 1px 3px rgba(0,0,0,.08)}.shadow{box-shadow:0 4px 12px rgba(0,0,0,.08)}',
  '.bg-transparent{background:transparent}.bg-background,.bg-\\[var\\(--background\\)\\]{background:var(--background)}.bg-card,.bg-\\[var\\(--card\\)\\]{background:var(--card)}.bg-muted,.bg-\\[var\\(--muted\\)\\]{background:var(--muted)}.bg-secondary,.bg-\\[var\\(--secondary\\)\\]{background:var(--secondary)}.bg-primary,.bg-\\[var\\(--primary\\)\\]{background:var(--primary)}',
  '.text-foreground,.text-\\[var\\(--foreground\\)\\]{color:var(--foreground)}.text-muted-foreground,.text-\\[var\\(--muted-foreground\\)\\]{color:var(--muted-foreground)}.text-primary,.text-\\[var\\(--primary\\)\\]{color:var(--primary)}.text-primary-foreground,.text-\\[var\\(--primary-foreground\\)\\]{color:var(--primary-foreground)}.text-success,.text-\\[var\\(--success\\)\\]{color:var(--success)}.text-warning,.text-\\[var\\(--warning\\)\\]{color:var(--warning)}.text-error,.text-\\[var\\(--error\\)\\]{color:var(--error)}',
  '.border-border,.border-\\[var\\(--border\\)\\]{border-color:var(--border)}.border-\\[var\\(--card-border\\)\\]{border-color:var(--card-border)}',
  '.cursor-pointer{cursor:pointer}.select-none{user-select:none}.transition,.transition-colors{transition:all .15s ease}.opacity-70{opacity:.7}.opacity-80{opacity:.8}',
  '[data-enso-pick-hover]{outline:2px solid var(--primary)!important;outline-offset:1px!important;cursor:crosshair!important}',
  '[data-enso-pick-selected]{outline:2px solid var(--primary)!important;background:color-mix(in srgb,var(--primary) 12%,transparent)!important}',
  '#__enso_marquee_box{position:fixed;pointer-events:none;z-index:2147483647;border:1.5px solid var(--primary);background:color-mix(in srgb,var(--primary) 15%,transparent);border-radius:4px;display:none}',
].join('\n');

function cssVarLines(tokens: ArtifactThemeTokens): string {
  return Object.entries(tokens)
    .map(([k, v]) => `${k}:${v};`)
    .join('');
}

function sanitizeCssCustomPropertyValue(raw: string): string {
  return raw.replace(/[{};<>\\\r\n]/g, '');
}

function initialParamCss(code: string): string {
  const params = extractArtifactParams(code);
  if (params.length === 0) return '';
  return params
    .map(
      (p) => `--param-${p.name}:${sanitizeCssCustomPropertyValue(formatParamCssValue(p, p.value))};`
    )
    .join('');
}

function buildBridgeScript(theme: VizTheme, inlineMode: boolean, rawSource: string): string {
  const initTokens = scriptSafeJson(THEME_TOKENS[theme]);
  const lineStarts: number[] = [0];
  for (let i = 0; i < rawSource.length; i += 1) {
    if (rawSource.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const lineStartsJson = scriptSafeJson(lineStarts);
  const lines = [
    '<script>(function(){',
    "const post=(m)=>{try{window.parent.postMessage(m,'*')}catch{}};",
    'const root=document.documentElement;',
    `const LINE_STARTS=${lineStartsJson};`,
    'const lineOf=(off)=>{let lo=0,hi=LINE_STARTS.length-1;while(lo<hi){const mid=(lo+hi+1)>>1;if(LINE_STARTS[mid]<=off)lo=mid;else hi=mid-1}return lo+1};',
    'const applyTheme=(t,tok)=>{',
    "  const scheme=t==='dark'?'dark':'light';",
    "  root.classList.toggle('dark',scheme==='dark');",
    "  root.classList.toggle('light',scheme==='light');",
    '  root.dataset.theme=scheme;',
    '  root.style.colorScheme=scheme;',
    '  for(const [k,v] of Object.entries(tok||{})) root.style.setProperty(k,String(v));',
    "  try{window.dispatchEvent(new CustomEvent('themechange',{detail:{theme:scheme,tokens:tok}}))}catch{}",
    '};',
    `applyTheme(${scriptSafeJson(theme)},${initTokens});`,
    'const applyParams=(vals)=>{',
    "  if(!vals||typeof vals!=='object')return;",
    '  for(const [k,v] of Object.entries(vals)){',
    "    root.style.setProperty('--param-'+k,String(v));",
    "    root.setAttribute('data-param-'+k,String(v));",
    '  }',
    "  try{window.dispatchEvent(new CustomEvent('enso:params',{detail:vals}))}catch{}",
    '};',
    "window.addEventListener('error',(e)=>post({type:'enso-artifact-error',message:String((e&&e.message)||'Script error')}));",
    "window.addEventListener('unhandledrejection',(e)=>{const r=e&&e.reason;post({type:'enso-artifact-error',message:String((r&&r.message)||r||'Unhandled rejection')})});",
    `if(${inlineMode ? 'true' : 'false'}){`,
    '  let last=0;',
    '  const report=()=>{',
    '    const b=document.body;if(!b)return;',
    '    const h=Math.ceil(Math.max(b.scrollHeight,b.getBoundingClientRect().height));',
    "    if(h>0&&h!==last){last=h;post({type:'enso-artifact-height',height:h})}",
    '  };',
    "  const ro=typeof ResizeObserver==='function'?new ResizeObserver(report):null;",
    '  const start=()=>{if(document.body&&ro)ro.observe(document.body);report();setTimeout(report,80);setTimeout(report,300)};',
    "  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();",
    '}',
    'let pickMode=false;let hoverEl=null;let dragStart=null;let marqueeEl=null;',
    "document.addEventListener('mouseup',()=>{",
    '  if(pickMode)return;',
    '  const sel=window.getSelection();',
    '  if(!sel||sel.isCollapsed)return;',
    '  const text=sel.toString().trim();if(!text)return;',
    '  try{',
    '    const rect=sel.getRangeAt(0).getBoundingClientRect();',
    "    post({type:'enso-artifact-selection',quote:text.slice(0,2000),rect:{x:rect.left,y:rect.top,width:rect.width,height:rect.height}});",
    '  }catch{}',
    '});',
    "const clearHover=()=>{if(hoverEl){hoverEl.removeAttribute('data-enso-pick-hover');hoverEl=null}};",
    'const selectorOf=(el)=>{',
    "  if(el.id)return '#'+el.id;",
    "  const cls=typeof el.className==='string'?el.className.trim().split(/\\s+/).filter(Boolean).slice(0,2).join('.'):'';",
    "  return el.tagName.toLowerCase()+(cls?'.'+cls:'');",
    '};',
    `const srcElOf=(target)=>{let cur=target;while(cur&&cur.nodeType===1){if(cur.hasAttribute('${ARTIFACT_SOURCE_ATTR}'))return cur;cur=cur.parentElement}return null};`,
    "const ensureMarquee=()=>{if(marqueeEl)return marqueeEl;marqueeEl=document.createElement('div');marqueeEl.id='__enso_marquee_box';document.body.appendChild(marqueeEl);return marqueeEl};",
    "document.addEventListener('mousemove',(e)=>{",
    '  if(!pickMode)return;',
    '  if(dragStart){',
    '    const box=ensureMarquee();',
    '    const x=Math.min(dragStart.x,e.clientX),y=Math.min(dragStart.y,e.clientY);',
    '    const w=Math.abs(e.clientX-dragStart.x),h=Math.abs(e.clientY-dragStart.y);',
    "    if(w>6||h>6){box.style.display='block';box.style.left=x+'px';box.style.top=y+'px';box.style.width=w+'px';box.style.height=h+'px';}",
    '    return;',
    '  }',
    '  const el=srcElOf(e.target);',
    "  if(el!==hoverEl){clearHover();if(el){hoverEl=el;el.setAttribute('data-enso-pick-hover','1')}}",
    '},true);',
    "document.addEventListener('mousedown',(e)=>{if(!pickMode||e.button!==0)return;e.preventDefault();e.stopPropagation();dragStart={x:e.clientX,y:e.clientY,target:e.target};},true);",
    "document.addEventListener('mouseup',(e)=>{",
    '  if(!pickMode||!dragStart)return;',
    '  e.preventDefault();e.stopPropagation();',
    '  const start=dragStart;dragStart=null;',
    "  if(marqueeEl)marqueeEl.style.display='none';",
    '  const x1=Math.min(start.x,e.clientX),y1=Math.min(start.y,e.clientY);',
    '  const x2=Math.max(start.x,e.clientX),y2=Math.max(start.y,e.clientY);',
    '  const isDrag=(x2-x1)>8&&(y2-y1)>8;',
    '  if(isDrag){',
    `    const all=[...document.querySelectorAll('[${ARTIFACT_SOURCE_ATTR}]')];`,
    '    const hits=all.filter((el)=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&r.left>=x1-4&&r.right<=x2+4&&r.top>=y1-4&&r.bottom<=y2+4;});',
    '    const top=hits.filter((el)=>!hits.some((other)=>other!==el&&other.contains(el)));',
    '    const primary=top[0]||srcElOf(start.target);if(!primary)return;',
    `    const off=Number(primary.getAttribute('${ARTIFACT_SOURCE_ATTR}'));`,
    `    const extras=top.slice(1).map((el)=>Number(el.getAttribute('${ARTIFACT_SOURCE_ATTR}'))).filter(Number.isFinite);`,
    "    const quote=top.map((el)=>(el.innerText||el.textContent||'').trim()).filter(Boolean).join(' · ').slice(0,500);",
    "    post({type:'enso-artifact-element',sourceOffset:Number.isFinite(off)?off:undefined,sourceLine:Number.isFinite(off)?lineOf(off):undefined,extraOffsets:extras,tagName:primary.tagName.toLowerCase(),selector:selectorOf(primary),quote,rect:{x:x1,y:y1,width:x2-x1,height:y2-y1}});",
    '    return;',
    '  }',
    '  const el=srcElOf(start.target);if(!el)return;',
    `  const off=Number(el.getAttribute('${ARTIFACT_SOURCE_ATTR}'));`,
    '  const r=el.getBoundingClientRect();',
    "  post({type:'enso-artifact-element',sourceOffset:Number.isFinite(off)?off:undefined,sourceLine:Number.isFinite(off)?lineOf(off):undefined,tagName:el.tagName.toLowerCase(),selector:selectorOf(el),quote:((el.innerText||el.textContent||'').trim()).slice(0,500),rect:{x:r.left,y:r.top,width:r.width,height:r.height}});",
    '},true);',
    "document.addEventListener('click',(e)=>{if(pickMode){e.preventDefault();e.stopPropagation()}},true);",
    "window.addEventListener('message',(event)=>{",
    '  if(event.source!==window.parent)return;',
    "  const d=event.data;if(!d||typeof d!=='object')return;",
    "  if(d.type==='enso-artifact-theme'){applyTheme(d.theme,d.tokens)}",
    "  else if(d.type==='enso-artifact-pick-mode'){pickMode=Boolean(d.enabled);if(!pickMode){clearHover();dragStart=null;if(marqueeEl)marqueeEl.style.display='none'}}",
    "  else if(d.type==='enso-artifact-params'){applyParams(d.values)}",
    "  else if(d.type==='enso-artifact-clear-selection'){try{window.getSelection()?.removeAllRanges()}catch{}}",
    '});',
    '})();</script>',
  ];
  return lines.join('\n');
}

/** 构造离线增强 HTML 产物文档：注入 CSP、主题色阶、离线工具类 CSS、data-enso-src 偏移与桥接脚本 */
export function buildArtifactHtmlDocument(params: {
  code: string;
  theme: VizTheme;
  inline?: boolean;
  paramOverrides?: Readonly<Record<string, ArtifactParamValue>>;
}): string {
  const { code, theme, inline = false } = params;
  const injected = injectArtifactSourceOffsets(code);
  const headInject = [
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`,
    `<style>:root{color-scheme:${theme};${cssVarLines(THEME_TOKENS[theme])}${initialParamCss(code)}}${OFFLINE_UTILITY_CSS}</style>`,
    buildBridgeScript(theme, inline, code),
    `<script>${vizExportRuntime({ requestType: 'enso-artifact-save-image', replyType: 'enso-artifact-image', bgVar: '--background' })}</script>`,
  ].join('\n');

  const trimmed = injected.trim();
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(
      /<head([^>]*)>/i,
      (_m, attrs: string) => `<head${attrs}>\n${headInject}`
    );
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(
      /<html([^>]*)>/i,
      (_m, attrs: string) => `<html${attrs}><head>${headInject}</head>`
    );
  }
  return `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${headInject}</head><body>${injected}</body></html>`;
}

export function resolveArtifactLineFromOffset(
  rawHtml: string,
  offset: number | undefined
): number | undefined {
  if (offset === undefined || !Number.isInteger(offset) || offset < 0) return undefined;
  return lineNumberAtOffset(rawHtml, offset);
}
