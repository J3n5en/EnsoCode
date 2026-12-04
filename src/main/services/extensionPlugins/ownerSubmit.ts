import { PLUGIN_INJECT_MAX_CHARS } from '@shared/extensionPlugins/protocol';

/** 确认条上给用户看的摘要上限 */
export const OWNER_SUBMIT_SUMMARY_MAX_CHARS = 200;
export const OWNER_SUBMIT_FORM_ID_MAX_CHARS = 128;
/** payload 序列化成 JSON 后的上限，与 session.inject 正文同为 32K 字符 */
export const OWNER_SUBMIT_PAYLOAD_MAX_CHARS = PLUGIN_INJECT_MAX_CHARS;
/** 每个插件每分钟最多提交几次 */
export const OWNER_SUBMIT_PER_MINUTE = 5;

export interface OwnerSubmitRequest {
  pluginId: string;
  sessionId: string;
  formId?: string;
  summary: string;
  /** payload 的 JSON 文本，原样进投递正文 */
  payloadJson: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serialize(value: unknown): string | null {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : null;
  } catch {
    return null;
  }
}

/** 页面经宿主确认条提交的内容；摘要和 payload 都由插件给，宿主只校验形状与大小 */
export function parseOwnerSubmit(
  raw: unknown
):
  | { ok: true; value: Omit<OwnerSubmitRequest, 'pluginId' | 'sessionId'> }
  | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: '参数不合法' };
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary || summary.length > OWNER_SUBMIT_SUMMARY_MAX_CHARS)
    return { ok: false, error: `summary 须是 1-${OWNER_SUBMIT_SUMMARY_MAX_CHARS} 字的文本` };
  const formId = raw.formId;
  if (
    formId !== undefined &&
    (typeof formId !== 'string' ||
      formId.length === 0 ||
      formId.length > OWNER_SUBMIT_FORM_ID_MAX_CHARS)
  )
    return { ok: false, error: 'formId 不合法' };
  const payloadJson = serialize(raw.payload ?? null);
  if (payloadJson === null) return { ok: false, error: 'payload 须能序列化为 JSON' };
  if (payloadJson.length > OWNER_SUBMIT_PAYLOAD_MAX_CHARS)
    return { ok: false, error: 'payload 超过 32K 字符' };
  return { ok: true, value: { summary, payloadJson, ...(formId ? { formId } : {}) } };
}

/** 投递正文：用户看到的确认条原文和插件给的数据都带上，秘书可以对照 */
export function ownerSubmitText(input: {
  pluginName: string;
  summary: string;
  formId?: string;
  payloadJson: string;
}): string {
  return [
    `用户在宿主确认条上亲手点了「发送」，把插件「${input.pluginName}」页面里的内容提交给秘书。`,
    `确认条原文：提交给秘书：${input.summary} ［发送］［取消］`,
    ...(input.formId ? [`表单：${input.formId}`] : []),
    '数据（JSON，由插件页面提供）：',
    input.payloadJson,
  ].join('\n');
}

/** 按插件滑动窗口限流；拒绝的不计数 */
export class OwnerSubmitLimiter {
  private readonly stamps = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly perMinute = OWNER_SUBMIT_PER_MINUTE
  ) {}

  admit(pluginId: string): boolean {
    const now = this.now();
    const recent = (this.stamps.get(pluginId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.perMinute) {
      this.stamps.set(pluginId, recent);
      return false;
    }
    recent.push(now);
    this.stamps.set(pluginId, recent);
    return true;
  }
}
