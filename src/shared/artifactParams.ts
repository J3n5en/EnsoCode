/**
 * HTML 产物参数化微调（参考 Kettu artifact-params）：
 * 页面可声明 `<script type="application/json" data-enso-params>{...}</script>`，
 * 查看器自动渲染滑块 / 色板 / 开关 / 枚举 / 文本控件，实时写入 CSS 变量 `--param-<name>`
 * 与 `data-param-<name>` 属性，并支持一键写回产物源码形成新版本。
 */

export const ARTIFACT_PARAMS_ATTR = 'data-enso-params';
export const ARTIFACT_PARAMS_MAX = 24;

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const UNIT_RE = /^[a-z%]{0,8}$/;
const LABEL_MAX = 60;
const TEXT_MAX = 200;
const OPTIONS_MAX = 20;

export type ArtifactParamValue = string | number | boolean;

interface ParamBase {
  name: string;
  label: string;
}

export type ArtifactPageParam =
  | (ParamBase & { type: 'color'; value: string })
  | (ParamBase & { type: 'text'; value: string })
  | (ParamBase & {
      type: 'number';
      value: number;
      min: number;
      max: number;
      step: number;
      unit: string;
    })
  | (ParamBase & { type: 'boolean'; value: boolean })
  | (ParamBase & { type: 'choice'; value: string; options: string[] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOneParam(name: string, value: unknown): ArtifactPageParam | null {
  if (!NAME_RE.test(name) || !isRecord(value)) return null;
  const label =
    typeof value.label === 'string' && value.label.trim()
      ? value.label.trim().slice(0, LABEL_MAX)
      : name;
  switch (value.type) {
    case 'color':
      return typeof value.value === 'string' && COLOR_RE.test(value.value)
        ? { name, label, type: 'color', value: value.value }
        : null;
    case 'text':
      return typeof value.value === 'string'
        ? { name, label, type: 'text', value: value.value.slice(0, TEXT_MAX) }
        : null;
    case 'number': {
      if (typeof value.value !== 'number' || !Number.isFinite(value.value)) return null;
      const num = (v: unknown, fb: number): number =>
        typeof v === 'number' && Number.isFinite(v) ? v : fb;
      const min = num(value.min, 0);
      const max = Math.max(min, num(value.max, 100));
      const step = Math.max(0.001, num(value.step, 1));
      const unit = typeof value.unit === 'string' && UNIT_RE.test(value.unit) ? value.unit : '';
      return {
        name,
        label,
        type: 'number',
        value: Math.min(max, Math.max(min, value.value)),
        min,
        max,
        step,
        unit,
      };
    }
    case 'boolean':
      return typeof value.value === 'boolean'
        ? { name, label, type: 'boolean', value: value.value }
        : null;
    case 'choice': {
      const options = Array.isArray(value.options)
        ? value.options
            .filter((o): o is string => typeof o === 'string' && o.length > 0)
            .map((o) => o.slice(0, LABEL_MAX))
            .slice(0, OPTIONS_MAX)
        : [];
      return typeof value.value === 'string' && options.includes(value.value)
        ? { name, label, type: 'choice', value: value.value, options }
        : null;
    }
    default:
      return null;
  }
}

const PARAMS_SCRIPT_RE =
  /<script\b(?=[^>]*\btype=["']application\/json["'])(?=[^>]*\bdata-enso-params\b)[^>]*>([\s\S]*?)<\/script>/i;

export function parseArtifactParamsJson(json: string): ArtifactPageParam[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const out: ArtifactPageParam[] = [];
  for (const [name, entry] of Object.entries(parsed)) {
    if (out.length >= ARTIFACT_PARAMS_MAX) break;
    const p = parseOneParam(name, entry);
    if (p) out.push(p);
  }
  return out;
}

export function extractArtifactParams(html: string): ArtifactPageParam[] {
  const match = PARAMS_SCRIPT_RE.exec(html);
  if (!match) return [];
  return parseArtifactParamsJson(match[1]);
}

export function validateParamValue(
  param: ArtifactPageParam,
  value: unknown
): ArtifactParamValue | null {
  switch (param.type) {
    case 'color':
      return typeof value === 'string' && COLOR_RE.test(value) ? value : null;
    case 'text':
      return typeof value === 'string' ? value.slice(0, TEXT_MAX) : null;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(param.max, Math.max(param.min, value))
        : null;
    case 'boolean':
      return typeof value === 'boolean' ? value : null;
    case 'choice':
      return typeof value === 'string' && param.options.includes(value) ? value : null;
  }
}

export function formatParamCssValue(param: ArtifactPageParam, value: ArtifactParamValue): string {
  if (param.type === 'number') return `${value}${param.unit}`;
  return String(value);
}

/** 把用户调好的参数值写回 HTML 里的 <script data-enso-params> 块，保留其余 JSON 结构 */
export function writeArtifactParamValues(
  html: string,
  updates: Readonly<Record<string, ArtifactParamValue>>
): string {
  const match = PARAMS_SCRIPT_RE.exec(html);
  if (!match) return html;
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(match[1]);
  } catch {
    return html;
  }
  if (!isRecord(rawObj)) return html;
  const validParams = parseArtifactParamsJson(match[1]);
  const byName = new Map(validParams.map((p) => [p.name, p]));
  let changed = false;
  const nextObj: Record<string, unknown> = { ...rawObj };
  for (const [name, nextVal] of Object.entries(updates)) {
    const spec = byName.get(name);
    if (!spec) continue;
    const checked = validateParamValue(spec, nextVal);
    if (checked === null) continue;
    const existing = nextObj[name];
    if (isRecord(existing)) {
      nextObj[name] = { ...existing, value: checked };
      changed = true;
    }
  }
  if (!changed) return html;
  const safeJson = JSON.stringify(nextObj, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const fullMatch = match[0];
  const openEnd = fullMatch.indexOf('>') + 1;
  const closeMatch = /<\/script\s*>$/i.exec(fullMatch);
  if (!closeMatch) return html;
  const closeStart = closeMatch.index;
  const replaced = `${fullMatch.slice(0, openEnd)}\n${safeJson}\n${fullMatch.slice(closeStart)}`;
  return html.slice(0, match.index) + replaced + html.slice(match.index + fullMatch.length);
}
