import { providerIdOfAccountKey } from '../types/oauthProviders';

/**
 * Google AI Ultra 订阅通道。
 *
 * provider 实现和 OAuth client 都在 pi 里（pi-coding-agent 的 ModelRuntime.create 会用 pi 自己的
 * 客户端注册它），EnsoCode 只消费、不在本仓库复刻任何 Google 凭证。
 */
export const GOOGLE_AI_ULTRA_PROVIDER_ID = 'google-ai-ultra';

/**
 * 计划请求按 Google 的 Unpaid Services 条款处理：Google 可能记录并审阅 prompt 与回复。
 * 登录流程里 pi 也会提示一次，这里让向导上常驻一份。
 */
export const GOOGLE_AI_ULTRA_TERMS_URL = 'https://ai.google.dev/gemini-api/terms#unpaid-services';

/** 向导上的知情提示（t() 用英文字面量做 key） */
export const GOOGLE_AI_ULTRA_NOTICE = {
  allowance: "Usage comes from your Google AI Ultra plan's monthly allowance.",
  terms:
    "Plan requests follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
  termsLinkLabel: 'Unpaid Services terms',
  relogin: 'The plan sign-in expires after 7 days. Sign in again to keep using it.',
} as const;

export const GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_KEY =
  'Monthly Google AI Ultra third-party allowance is exhausted. Switch to a Gemini API key to continue.';

export const GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_WITH_RESET_KEY =
  'Monthly Google AI Ultra third-party allowance is exhausted (resets in {{remaining}}). Switch to a Gemini API key to continue.';

export interface GoogleAiUltraMonthlyQuotaMatch {
  resetsIn?: string;
}

const MONTHLY_ALLOWANCE_NAMED = /monthly google ai ultra allowance reached/i;
const REACHED_ULTRA_ALLOWANCE =
  /reached\s+(?:your\s+monthly|today's)\s+.*?google\s+ai\s+ultra.*?(?:allowance|limit)/i;
const REACHED_GENERIC_ALLOWANCE = /reached\s+(?:your\s+monthly|today's)\s+.*?(?:allowance|limit)/i;
const RESET_IN =
  /resets?\s+in\s+(\d+d\s+\d+h|\d+h\s+\d+m|\d+m|\d+\s*(?:days?|hours?|hrs?|minutes?|mins?))/i;
const CONNECT_GUIDE = /ai\.dev\/connect/i;

function isUltraProvider(providerId: string | undefined): boolean {
  return (
    providerId !== undefined && providerIdOfAccountKey(providerId) === GOOGLE_AI_ULTRA_PROVIDER_ID
  );
}

/** 月度额度用完。按分钟突发、计划外模型、其它 provider 的额度文案都返回 null。 */
export function matchGoogleAiUltraMonthlyQuotaError(
  errorMessage: string | undefined,
  providerId?: string
): GoogleAiUltraMonthlyQuotaMatch | null {
  if (!errorMessage) return null;
  const named = MONTHLY_ALLOWANCE_NAMED.test(errorMessage);
  const ultra = REACHED_ULTRA_ALLOWANCE.test(errorMessage);
  const generic = REACHED_GENERIC_ALLOWANCE.test(errorMessage);
  const matched =
    named ||
    ultra ||
    (generic && (isUltraProvider(providerId) || CONNECT_GUIDE.test(errorMessage)));
  if (!matched) return null;
  const resets = RESET_IN.exec(errorMessage);
  return resets?.[1] ? { resetsIn: resets[1] } : {};
}

/**
 * 命中月度额度时换成可翻译文案。未命中走 t(原文)，时间线行若要保留未翻译原文，调用前先判断是否命中。
 */
export function formatSessionErrorMessage(
  errorMessage: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  providerId?: string
): string {
  const match = matchGoogleAiUltraMonthlyQuotaError(errorMessage, providerId);
  if (!match) return t(errorMessage);
  if (match.resetsIn) {
    return t(GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_WITH_RESET_KEY, { remaining: match.resetsIn });
  }
  return t(GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_KEY);
}
