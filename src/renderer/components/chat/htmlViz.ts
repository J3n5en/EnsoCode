import { redactSecrets } from '@shared/redactSecrets';
import { MAX_CANVAS_SIDE } from './mermaidExport';

export type VizTheme = 'light' | 'dark';

export const VIZ_SANDBOX = 'allow-scripts';
export const VIZ_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src 'none'";
export const VIZ_MIN_HEIGHT = 80;
export const VIZ_MAX_HEIGHT = 1200;
export const VIZ_READY_TIMEOUT_MS = 5000;
/** 导出 PNG 优先 2x，和 mermaid 导出一致；超长内容按画布上限收缩 */
export const VIZ_EXPORT_SCALE = 2;
/** 单条 postMessage 的字符上限，超过就降级成导出 SVG，不把几十 MB 塞进结构化克隆 */
export const VIZ_IMAGE_MAX_CHARS = 24 * 1024 * 1024;
export const VIZ_EXPORT_TIMEOUT_MS = 10000;
export const VIZ_FOLLOWUP_MAX_CHARS = 2000;
export const VIZ_FOLLOWUP_LABEL_MAX_CHARS = 120;
export const VIZ_FOLLOWUP_EVENT = 'enso:viz-followup';

export const VIZ_TOKEN_NAMES = [
  'bg',
  'surface',
  'fg',
  'muted',
  'border',
  'accent',
  'accent2',
  'grid',
] as const;
type VizTokenName = (typeof VIZ_TOKEN_NAMES)[number];
export type VizTokens = Record<`--enso-viz-${VizTokenName}`, string>;

/** 取自 Enso 内置主题的 sunken / text / accent 色阶；浅色底不用纯白，深色底不用纯黑 */
const TOKENS: Record<VizTheme, Record<VizTokenName, string>> = {
  light: {
    bg: '#f7f7f9',
    surface: '#fcfcfd',
    fg: '#1d1c23',
    muted: '#5a5966',
    border: '#dcdbe3',
    accent: '#5b4bd5',
    accent2: '#0b7f72',
    grid: '#e7e6ec',
  },
  dark: {
    bg: '#1e1e23',
    surface: '#27272d',
    fg: '#ececf1',
    muted: '#a9a8b4',
    border: '#3a3a43',
    accent: '#a194ff',
    accent2: '#3ccbb5',
    grid: '#2f2f36',
  },
};

export function vizTokens(theme: VizTheme): VizTokens {
  const set = TOKENS[theme];
  return Object.fromEntries(
    VIZ_TOKEN_NAMES.map((name) => [`--enso-viz-${name}`, set[name]])
  ) as VizTokens;
}

export function isHtmlVizLanguage(lang: string | undefined): boolean {
  const value = lang?.toLowerCase();
  return value === 'html-viz' || value === 'htmlviz';
}

export function clampVizHeight(height: number): number {
  if (!Number.isFinite(height)) return VIZ_MIN_HEIGHT;
  return Math.min(VIZ_MAX_HEIGHT, Math.max(VIZ_MIN_HEIGHT, Math.ceil(height)));
}

/** 嵌进 <script> 的 JSON：< 与行分隔符转义，防止 </script、<!-- 提前闭合脚本 */
export function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export type VizMessage =
  | { type: 'enso-viz-height'; height: number }
  | { type: 'enso-viz-error'; message: string };

export function parseVizMessage(data: unknown): VizMessage | null {
  if (!data || typeof data !== 'object') return null;
  const msg = data as Record<string, unknown>;
  if (msg.type === 'enso-viz-height' && typeof msg.height === 'number')
    return { type: msg.type, height: msg.height };
  if (msg.type === 'enso-viz-error')
    return { type: msg.type, message: String(msg.message ?? '').slice(0, 500) };
  return null;
}

export type VizFollowUpMode = 'fill' | 'send';

export interface VizFollowUpMessage {
  type: 'enso-viz-followup';
  prompt: string;
  mode: VizFollowUpMode;
  label?: string;
}

const PASSWORD_INPUT_TAG_RE = /<input\b(?=[^>]*\btype\s*=\s*(?:["']?password["']?))[^>]*>/gi;
const INPUT_VALUE_ATTR_RE = /(\bvalue\s*=\s*)(["'])((?:\\[\s\S]|(?!\2)[^\\])*)\2/i;
const INPUT_BARE_VALUE_ATTR_RE = /(\bvalue\s*=\s*)([^\s"'<>`]+)/i;

/** 剥离沙箱跟进提示里的密码输入值、密码字段 HTML 属性与常见密钥 token */
export function redactVizFollowUpText(
  text: string,
  passwordValues: readonly string[] = []
): string {
  let out = text.replace(/\0/g, '');
  const uniqueSecrets = [...new Set(passwordValues.map((v) => v.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length
  );
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(PASSWORD_INPUT_TAG_RE, (tag) => {
    if (INPUT_VALUE_ATTR_RE.test(tag)) {
      return tag.replace(INPUT_VALUE_ATTR_RE, '$1$2[REDACTED]$2');
    }
    return tag.replace(INPUT_BARE_VALUE_ATTR_RE, '$1"[REDACTED]"');
  });
  return redactSecrets(out);
}

/** 宿主侧校验并脱敏沙箱内点击触发的跟进提示消息；不可信输入一律按 unknown 收窄 */
export function parseVizFollowUpMessage(data: unknown): VizFollowUpMessage | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const msg = data as Record<string, unknown>;
  if (msg.type !== 'enso-viz-followup') return null;
  if (typeof msg.prompt !== 'string') return null;

  const rawPrompt = msg.prompt.replace(/\0/g, '').trim();
  if (!rawPrompt || rawPrompt.length > VIZ_FOLLOWUP_MAX_CHARS) return null;

  let mode: VizFollowUpMode = 'fill';
  if (msg.mode !== undefined) {
    if (msg.mode !== 'fill' && msg.mode !== 'send') return null;
    mode = msg.mode;
  }

  let label: string | undefined;
  if (msg.label !== undefined) {
    if (typeof msg.label !== 'string') return null;
    const cleanedLabel = redactVizFollowUpText(msg.label.replace(/\s+/g, ' ').trim()).slice(
      0,
      VIZ_FOLLOWUP_LABEL_MAX_CHARS
    );
    if (cleanedLabel) label = cleanedLabel;
  }

  const prompt = redactVizFollowUpText(rawPrompt).trim();
  if (!prompt || prompt.length > VIZ_FOLLOWUP_MAX_CHARS) return null;

  return {
    type: 'enso-viz-followup',
    prompt,
    mode,
    ...(label ? { label } : {}),
  };
}

export function vizThemeMessage(theme: VizTheme) {
  return { type: 'enso-viz-theme', theme, tokens: vizTokens(theme) } as const;
}

export type SandboxImageFormat = 'png' | 'svg';

/** 宿主 → 内层：请把当前内容导成图片；id 用来把回包对上是哪一次点击 */
export function vizSaveImageMessage(id: number) {
  return { type: 'enso-viz-save-image', id } as const;
}

export type SandboxImageReply<TType extends string = 'enso-viz-image'> =
  | {
      type: TType;
      id: number;
      kind: 'png';
      dataUrl: string;
      width: number;
      height: number;
    }
  | { type: TType; id: number; kind: 'svg'; svg: string; reason: string }
  | { type: TType; id: number; kind: 'failed'; reason: string };

export type VizImageReply = SandboxImageReply<'enso-viz-image'>;

const PNG_DATA_URL = 'data:image/png;base64,';

/** 内层是同源的不可信内容，回包一律按 unknown 收窄：形状、类型、体积都要卡 */
export function parseSandboxImageReply<TType extends string>(
  data: unknown,
  expectedType: TType
): SandboxImageReply<TType> | null {
  if (!data || typeof data !== 'object') return null;
  const msg = data as Record<string, unknown>;
  if (msg.type !== expectedType) return null;
  const id = msg.id;
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  if (msg.kind === 'png') {
    const { dataUrl, width, height } = msg;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_DATA_URL)) return null;
    if (dataUrl.length > VIZ_IMAGE_MAX_CHARS) return null;
    if (typeof width !== 'number' || typeof height !== 'number') return null;
    if (!(width > 0) || !(height > 0)) return null;
    return { type: expectedType, id, kind: 'png', dataUrl, width, height };
  }
  if (msg.kind === 'svg') {
    const { svg, reason } = msg;
    if (typeof svg !== 'string' || !svg.includes('<svg')) return null;
    if (svg.length > VIZ_IMAGE_MAX_CHARS) return null;
    return { type: expectedType, id, kind: 'svg', svg, reason: String(reason ?? '').slice(0, 200) };
  }
  if (msg.kind === 'failed')
    return {
      type: expectedType,
      id,
      kind: 'failed',
      reason: String(msg.reason ?? '').slice(0, 200),
    };
  return null;
}

export function parseVizImageReply(data: unknown): VizImageReply | null {
  return parseSandboxImageReply(data, 'enso-viz-image');
}

export type VizFailure = { kind: 'timedOut' } | { kind: 'error'; message: string };

export interface VizState {
  height: number | null;
  failure: VizFailure | null;
}

export const VIZ_INITIAL_STATE: VizState = { height: null, failure: null };

export type VizEvent = VizMessage | { type: 'enso-viz-timeout' };

/** 超时只是占位（脚本可能慢或还没上报高度），收到高度即恢复；脚本错误则粘住不再尝试渲染 */
export function nextVizState(state: VizState, event: VizEvent): VizState {
  if (event.type === 'enso-viz-timeout')
    return state.height !== null || state.failure !== null
      ? state
      : { ...state, failure: { kind: 'timedOut' } };
  if (event.type === 'enso-viz-height')
    return state.failure?.kind === 'error'
      ? state
      : { height: clampVizHeight(event.height), failure: null };
  return { ...state, failure: { kind: 'error', message: event.message } };
}

const BASE_CSS =
  'html,body{margin:0;background:var(--enso-viz-bg);color:var(--enso-viz-fg)}' +
  'body{padding:12px;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}';

/** 跑在用户代码之前：写主题变量、就地换主题、上报高度与脚本错误、提供带密码脱敏的交互跟进通道 */
function harness(initial: { theme: VizTheme; tokens: VizTokens }): string {
  const followUpConfig = scriptSafeJson({
    maxChars: VIZ_FOLLOWUP_MAX_CHARS,
    maxLabelChars: VIZ_FOLLOWUP_LABEL_MAX_CHARS,
  });
  return `(()=>{
const names=${scriptSafeJson(Object.keys(initial.tokens))};
const FU=${followUpConfig};
const post=(m)=>{try{parent.postMessage(m,'*')}catch(_){}};
const apply=(theme,tokens)=>{const r=document.documentElement;r.dataset.ensoTheme=theme;r.style.colorScheme=theme;for(const k of names){if(typeof tokens[k]==='string')r.style.setProperty(k,tokens[k])}};
const init=${scriptSafeJson(initial)};
apply(init.theme,init.tokens);
const SENSITIVE_FIELD=/(?:\\bpass\\b|pass(?:word|wd|phrase|code)|pwd|secret|token(?!s)|api[-_]?key|auth(?!or)|credential|one-time-code|cc-csc|cc-number)/i;
const PLAIN_TYPES=/^(?:range|number|checkbox|radio|color|date|datetime-local|month|week|time|button|submit|reset)$/;
const isSensitiveEl=(el)=>{
 if(!el||el.nodeType!==1)return false;
 const tag=String(el.tagName||el.localName||'').toLowerCase();
 if(tag!=='input'&&tag!=='textarea')return false;
 const type=String((typeof el.getAttribute==='function'&&el.getAttribute('type'))||el.type||'').toLowerCase();
 if(type==='password')return true;
 if(typeof el.hasAttribute==='function'&&el.hasAttribute('data-enso-secret'))return true;
 if(PLAIN_TYPES.test(type))return false;
 const meta=['name','id','autocomplete','placeholder'].map((a)=>String((typeof el.getAttribute==='function'&&el.getAttribute(a))||el[a]||'')).join(' ');
 return SENSITIVE_FIELD.test(meta);
};
const collectSensitiveValues=()=>{
 const values=[];
 if(!document||typeof document.querySelectorAll!=='function')return values;
 try{
  const nodes=document.querySelectorAll('input,textarea');
  for(let i=0;i<nodes.length;i++){
   const el=nodes[i];
   if(!isSensitiveEl(el))continue;
   const raw=typeof el.value==='string'?el.value.trim():'';
   if(raw&&values.indexOf(raw)===-1)values.push(raw);
  }
 }catch(_){}
 values.sort((a,b)=>b.length-a.length);
 return values;
};
const redactPayload=(input)=>{
 let out=String(input==null?'':input).replace(/\\0/g,'');
 const secrets=collectSensitiveValues();
 for(let i=0;i<secrets.length;i++)out=out.split(secrets[i]).join('[REDACTED]');
 out=out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,'[REDACTED]');
 out=out.replace(/\\b(Bearer|Basic|Token)\\s+[A-Za-z0-9._~+/=-]{8,}/gi,'$1 [REDACTED]');
 out=out.replace(/\\b(?:sk-[A-Za-z0-9_-]{8,}|gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,})/g,'[REDACTED]');
 out=out.replace(/((?<![\\w-])[\\w-]*(?:key|token|secret|password|passwd|pwd|passphrase|authorization|auth|cookie|credentials?|signature)["']?\\s*[:=]\\s*)(["'])(?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*\\2/gi,'$1$2[REDACTED]$2');
 out=out.replace(/((?<![\\w-])[\\w-]*(?:key|token|secret|password|passwd|pwd|passphrase|authorization|auth|cookie|credentials?|signature)["']?\\s*[:=](?![=>])\\s*)([^\\s"'&,;}{\\]]+)/gi,'$1[REDACTED]');
 return out;
};
const emitFollowUp=(rawPrompt,opts)=>{
 if(typeof rawPrompt!=='string')return false;
 const prompt=redactPayload(rawPrompt).trim();
 if(!prompt||prompt.length>FU.maxChars)return false;
 const mode=opts&&opts.mode==='send'?'send':'fill';
 const rawLabel=opts&&typeof opts.label==='string'?redactPayload(opts.label).replace(/\\s+/g,' ').trim().slice(0,FU.maxLabelChars):'';
 const msg={type:'enso-viz-followup',prompt:prompt,mode:mode};
 if(rawLabel)msg.label=rawLabel;
 post(msg);
 return true;
};
const api=Object.freeze({followUp:(prompt,opts)=>emitFollowUp(prompt,opts),sendPrompt:(prompt,opts)=>emitFollowUp(prompt,Object.assign({},opts,{mode:'send'}))});
try{const target=typeof window!=='undefined'?window:globalThis;if(target&&!target.ensoViz)target.ensoViz=api}catch(_){}
if(document&&typeof document.addEventListener==='function'){
 document.addEventListener('click',(e)=>{
  const start=e&&e.target;
  if(!start||isSensitiveEl(start))return;
  let el=start;
  while(el&&el.nodeType===1){
   if(typeof el.getAttribute==='function'){
    const p=el.getAttribute('data-enso-followup')||el.getAttribute('data-enso-prompt');
    if(p){
     const m=el.getAttribute('data-enso-followup-mode')||el.getAttribute('data-enso-mode');
     const l=el.getAttribute('data-enso-followup-label')||(typeof el.textContent==='string'?el.textContent:'');
     emitFollowUp(p,{mode:m==='send'?'send':'fill',label:l});
     return;
    }
   }
   el=el.parentElement||null;
  }
 });
}
addEventListener('message',(e)=>{const d=e.data;if(e.source!==parent||!d||d.type!=='enso-viz-theme'||(d.theme!=='light'&&d.theme!=='dark')||!d.tokens||typeof d.tokens!=='object')return;apply(d.theme,d.tokens)});
addEventListener('error',(e)=>post({type:'enso-viz-error',message:String((e&&e.message)||'Script error')}));
addEventListener('unhandledrejection',(e)=>{const r=e&&e.reason;post({type:'enso-viz-error',message:String((r&&r.message)||r||'Unhandled rejection')})});
let last=-1;
const report=()=>{const b=document.body;if(!b)return;const s=getComputedStyle(b);const h=Math.ceil(b.getBoundingClientRect().height+parseFloat(s.marginTop)+parseFloat(s.marginBottom));if(h!==last){last=h;post({type:'enso-viz-height',height:h})}};
addEventListener('DOMContentLoaded',()=>{report();if(typeof ResizeObserver==='function')new ResizeObserver(report).observe(document.body)});
addEventListener('load',report);
})();`;
}

/**
 * 跑在内层沙箱里：把当前内容序列化成自包含 SVG，再栅格化成 PNG 回传。
 * 只有内层拿得到用户内容的 DOM（沙箱是不透明源，父窗口够不着），所以序列化和栅格化都必须在这里做。
 * 图片文档没有 CSS 变量、没有外部字体、没有网络，计算样式必须在这边烤成实际颜色，否则导出的是无主题的裸色。
 */
export interface VizExportRuntimeOptions {
  requestType?: string;
  replyType?: string;
  bgVar?: string;
}

export function vizExportRuntime(options: VizExportRuntimeOptions = {}): string {
  const config = scriptSafeJson({
    scale: VIZ_EXPORT_SCALE,
    maxSide: MAX_CANVAS_SIDE,
    maxChars: VIZ_IMAGE_MAX_CHARS,
    requestType: options.requestType ?? 'enso-viz-save-image',
    replyType: options.replyType ?? 'enso-viz-image',
    bgVar: options.bgVar ?? '--enso-viz-bg',
  });
  return `(()=>{
const CFG=${config};
const SVGNS='http://www.w3.org/2000/svg';
const HTMLNS='http://www.w3.org/1999/xhtml';
const DROP=new Set(['script','style','link','template','iframe','object','embed','video','audio','noscript']);
const SKIP_ATTRS=new Set(['data-enso-src','data-enso-pick-hover','data-enso-pick-selected']);
// SVG 子树只带绘制属性；fill:none 这类值有语义，不能像 HTML 那样过滤
const PAINT=['fill','fill-opacity','fill-rule','stroke','stroke-width','stroke-opacity','stroke-linecap','stroke-linejoin','opacity','visibility','font-family','font-size','font-weight','font-style','letter-spacing','text-anchor','text-decoration','dominant-baseline','stop-color','stop-opacity','paint-order','marker-start','marker-mid','marker-end'];
const LAYOUT=['display','position','box-sizing','color','background-color','background-image','background-position','background-repeat','background-size','border-top-width','border-right-width','border-bottom-width','border-left-width','border-top-style','border-right-style','border-bottom-style','border-left-style','border-top-color','border-right-color','border-bottom-color','border-left-color','border-top-left-radius','border-top-right-radius','border-bottom-left-radius','border-bottom-right-radius','font-family','font-size','font-weight','font-style','line-height','text-align','text-decoration-line','text-decoration-color','white-space','word-break','letter-spacing','margin-top','margin-right','margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left','opacity','transform','transform-origin','box-shadow','flex-direction','flex-wrap','flex-grow','flex-shrink','flex-basis','align-items','align-self','justify-content','gap','row-gap','column-gap','grid-template-columns','grid-template-rows','grid-column','grid-row','width','height','max-width','overflow','vertical-align','list-style-type','list-style-position','border-collapse','border-spacing'];
const post=(m)=>{try{parent.postMessage(m,'*')}catch(_){}};
const parseColor=(v)=>{
 const s=String(v==null?'':v).trim();
 const rgb=/^rgba?\\(([^)]*)\\)$/.exec(s);
 if(rgb){
  const p=rgb[1].split(/[,\\s\\/]+/).filter(Boolean).map(Number);
  if(p.length<3||!p.slice(0,3).every((n)=>isFinite(n)))return null;
  return [p[0],p[1],p[2],p.length>3&&isFinite(p[3])?p[3]:1];
 }
 const hex=/^#([0-9a-fA-F]{3,8})$/.exec(s);
 if(!hex)return null;
 const raw=hex[1].length===3?hex[1].replace(/./g,(c)=>c+c):hex[1];
 if(raw.length!==6&&raw.length!==8)return null;
 return [parseInt(raw.slice(0,2),16),parseInt(raw.slice(2,4),16),parseInt(raw.slice(4,6),16),raw.length===8?parseInt(raw.slice(6,8),16)/255:1];
};
// 导出底色：用 body/html 解析后的实际颜色；透明/缺失时退回主题背景变量
const background=()=>{
 const own=getComputedStyle(document.body).backgroundColor;
 const c=parseColor(own);
 if(c&&c[3]>0)return own;
 const rootStyle=getComputedStyle(document.documentElement);
 const rootBg=rootStyle.backgroundColor;
 const rc=parseColor(rootBg);
 if(rc&&rc[3]>0)return rootBg;
 const token=(rootStyle.getPropertyValue(CFG.bgVar)||'').trim()||(rootStyle.getPropertyValue('--enso-viz-bg')||'').trim();
 return token||'#ffffff';
};
// 把计算样式摊平成声明串：图片文档里没有样式表、没有 CSS 变量，靠这一份才画得和预览一样
const decls=(el)=>{
 const cs=getComputedStyle(el);
 const isSvg=el.namespaceURI===SVGNS;
 const names=isSvg?PAINT:LAYOUT;
 const out=[];
 for(let i=0;i<names.length;i++){
  const name=names[i];
  const value=String(cs.getPropertyValue(name)||'').trim();
  if(!value)continue;
  // HTML 的 auto/normal/none 是默认值，铺进导出文档只会互相打架；display 例外，none 必须保留
  if(!isSvg&&name!=='display'&&(value==='auto'||value==='normal'||value==='none'))continue;
  out.push(name+':'+value);
 }
 return out.join(';');
};
const measure=(body)=>{
 const cs=getComputedStyle(body);
 const rect=body.getBoundingClientRect();
 const mt=parseFloat(cs.marginTop)||0;
 const mb=parseFloat(cs.marginBottom)||0;
 // 宽度取内容框与 scrollWidth 的较大者：内层出现横向滚动条时，溢出部分也要导出去
 const w=Math.round(Math.max(rect.width,body.scrollWidth||0))||document.documentElement.clientWidth||0;
 const h=Math.ceil(Math.max(rect.height,body.scrollHeight||0)+mt+mb);
 return {w:w,h:h};
};
// 内容只有一个 <svg> 时走纯矢量路径：不经过 foreignObject，保真度最高
const singleSvg=(body)=>{
 const kids=[];
 const list=body.children||[];
 for(let i=0;i<list.length;i++){
  const el=list[i];
  const tag=String(el.localName||'').toLowerCase();
  if(el.id==='__enso_marquee_box')continue;
  if(DROP.has(tag))continue;
  const rect=el.getBoundingClientRect();
  if(rect.width<1&&rect.height<1)continue;
  kids.push(el);
 }
 const only=kids.length===1?kids[0]:null;
 if(!only||only.namespaceURI!==SVGNS||String(only.localName).toLowerCase()!=='svg')return null;
 return only;
};
const svgMarkup=(svg,w,h)=>{
 const clone=svg.cloneNode(true);
 const src=[svg].concat(Array.prototype.slice.call(svg.querySelectorAll('*')));
 const dst=[clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*')));
 for(let i=0;i<src.length;i++){
  const style=decls(src[i]);
  if(style)dst[i].setAttribute('style',(dst[i].getAttribute('style')||'')+';'+style);
  SKIP_ATTRS.forEach((an)=>{if(dst[i].removeAttribute)dst[i].removeAttribute(an)});
 }
 clone.setAttribute('width',String(w));
 clone.setAttribute('height',String(h));
 // max-width:100% 之类会让图片文档按容器二次缩放，导出尺寸就对不上了
 const style=String(clone.getAttribute('style')||'').replace(/(^|;)\\s*(max-width|max-height|width|height)\\s*:[^;]*/gi,'');
 if(style.replace(/^;/,''))clone.setAttribute('style',style.replace(/^;/,''));
 else clone.removeAttribute('style');
 return new XMLSerializer().serializeToString(clone);
};
// 含 HTML/CSS 时整页塞进 foreignObject：图片文档里保留命名空间的嵌套 <svg> 才能正常绘制
const domMarkup=(body,w,h,bg)=>{
 const holder=document.createElementNS(HTMLNS,'div');
 const walk=(src,dst)=>{
  const style=decls(src);
  if(style)dst.setAttribute('style',style);
  const kids=src.childNodes||[];
  for(let i=0;i<kids.length;i++){
   const child=kids[i];
   if(child.nodeType===3){dst.appendChild(document.createTextNode(child.nodeValue));continue}
   if(child.nodeType!==1)continue;
   const tag=String(child.localName||'').toLowerCase();
   if(child.id==='__enso_marquee_box')continue;
   if(DROP.has(tag))continue;
   if(tag==='canvas'){
    let url='';
    // 跨域图片会污染画布，这里失败就是真的导不出来，交给上层降级
    try{url=child.toDataURL('image/png')}catch(err){throw new Error('canvas-tainted')}
    const img=document.createElementNS(HTMLNS,'img');
    img.setAttribute('src',url);
    img.setAttribute('width',String(child.width));
    img.setAttribute('height',String(child.height));
    const cstyle=decls(child);
    if(cstyle)img.setAttribute('style',cstyle);
    dst.appendChild(img);
    continue;
   }
   const el=document.createElementNS(child.namespaceURI||HTMLNS,child.localName);
   const attrs=child.attributes||[];
   for(let k=0;k<attrs.length;k++){const an=attrs[k].name;if(SKIP_ATTRS.has(an.toLowerCase()))continue;try{el.setAttribute(an,attrs[k].value)}catch(_){}}
   walk(child,el);
   dst.appendChild(el);
  }
 };
 walk(body,holder);
 return '<svg xmlns="'+SVGNS+'" width="'+w+'" height="'+h+'">'
  +'<rect width="100%" height="100%" fill="'+bg+'"/>'
  +'<foreignObject width="100%" height="100%">'+new XMLSerializer().serializeToString(holder)+'</foreignObject></svg>';
};
const build=(bg)=>{
 const body=document.body;
 const size=measure(body);
 const svg=singleSvg(body);
 if(svg){
  const rect=svg.getBoundingClientRect();
  const w=Math.max(1,Math.round(rect.width));
  const h=Math.max(1,Math.round(rect.height));
  return {markup:svgMarkup(svg,w,h),w:w,h:h};
 }
 return {markup:domMarkup(body,size.w,size.h,bg),w:size.w,h:size.h};
};
const scaleFor=(w,h)=>{
 const limit=Math.sqrt((CFG.maxSide*CFG.maxSide)/(w*h));
 const scale=Math.min(CFG.scale,CFG.maxSide/w,CFG.maxSide/h,limit);
 return scale>=1?scale:0;
};
// 64x64 最近邻缩样：任何一笔墨色都留着，用来看导出是不是整张空白（引擎不支持 foreignObject 时的静默失败）
const hasInk=(canvas,bg)=>{
 const base=parseColor(bg)||[255,255,255,1];
 const probe=document.createElement('canvas');
 probe.width=64;
 probe.height=64;
 const ctx=probe.getContext('2d');
 if(!ctx)return true;
 ctx.imageSmoothingEnabled=false;
 ctx.drawImage(canvas,0,0,64,64);
 const data=ctx.getImageData(0,0,64,64).data;
 for(let i=0;i<data.length;i+=4){
  if(Math.abs(data[i]-base[0])+Math.abs(data[i+1]-base[1])+Math.abs(data[i+2]-base[2])>10)return true;
 }
 return false;
};
const loadImage=(markup)=>new Promise((resolve,reject)=>{
 const img=new Image();
 img.onload=()=>resolve(img);
 img.onerror=()=>reject(new Error('svg-decode-failed'));
 img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(markup);
});
const rasterize=(markup,w,h,scale,bg)=>loadImage(markup).then((img)=>{
 const canvas=document.createElement('canvas');
 canvas.width=Math.max(1,Math.floor(w*scale));
 canvas.height=Math.max(1,Math.floor(h*scale));
 const ctx=canvas.getContext('2d');
 if(!ctx)throw new Error('no-2d-context');
 ctx.fillStyle=bg;
 ctx.fillRect(0,0,canvas.width,canvas.height);
 ctx.drawImage(img,0,0,canvas.width,canvas.height);
 // 被污染的画布在这里抛 SecurityError，正是要挡住的失败
 const url=canvas.toDataURL('image/png');
 if(url.indexOf('data:image/png;base64,')!==0)throw new Error('no-png');
 if(!hasInk(canvas,bg))throw new Error('blank');
 return url;
});
const reasonOf=(err)=>{
 const text=String((err&&err.message)||err||'export-failed');
 return text.slice(0,120);
};
const exportImage=(id,format)=>{
 const reply=(fields)=>{
  const message={type:CFG.replyType,id:id};
  for(const key in fields)message[key]=fields[key];
  post(message);
 };
 let built=null;
 try{
  const body=document.body;
  const size=measure(body);
  if(!size.w||!size.h||size.w<2||size.h<2){reply({kind:'failed',reason:'hidden'});return}
  const bg=background();
  built=build(bg);
  if(built.markup.length>CFG.maxChars){reply({kind:'failed',reason:'payload-too-large'});return}
  if(format==='svg'){reply({kind:'svg',svg:built.markup,reason:'requested'});return}
  const scale=scaleFor(built.w,built.h);
  if(!scale){reply({kind:'svg',svg:built.markup,reason:'too-large'});return}
  rasterize(built.markup,built.w,built.h,scale,bg).then((url)=>{
   if(url.length>CFG.maxChars){reply({kind:'failed',reason:'payload-too-large'});return}
   reply({kind:'png',dataUrl:url,width:Math.round(built.w*scale),height:Math.round(built.h*scale)});
  }).catch((err)=>{
   // PNG 出不来时把自包含 SVG 交给用户：浏览器能打开、能打印，比一句“失败”有用
   reply({kind:'svg',svg:built.markup,reason:reasonOf(err)});
  });
 }catch(err){
  if(built&&built.markup)reply({kind:'svg',svg:built.markup,reason:reasonOf(err)});
  else reply({kind:'failed',reason:reasonOf(err)});
 }
};
addEventListener('message',(event)=>{
 const data=event.data;
 if(event.source!==parent||!data||typeof data!=='object')return;
 if(data.type!==CFG.requestType||typeof data.id!=='number')return;
 exportImage(data.id,data.format==='svg'?'svg':'png');
});
})();`;
}

/** 用户 HTML 不做清洗，隔离靠 sandbox="allow-scripts" + CSP */
export function buildHtmlVizDocument({ code, theme }: { code: string; theme: VizTheme }): string {
  const script = harness({ theme, tokens: vizTokens(theme) });
  return (
    `<!doctype html><html lang="en" data-enso-theme="${theme}" style="color-scheme:${theme}"><head>` +
    `<meta http-equiv="Content-Security-Policy" content="${VIZ_CSP}">` +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<style>${BASE_CSS}</style><script>${script}</script>` +
    `<script>${vizExportRuntime()}</script></head><body>${code}</body></html>`
  );
}
