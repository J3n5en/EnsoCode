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
