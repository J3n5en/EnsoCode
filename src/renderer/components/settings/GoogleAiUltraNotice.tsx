import { GOOGLE_AI_ULTRA_NOTICE, GOOGLE_AI_ULTRA_TERMS_URL } from '@shared/providers/googleAiUltra';
import { ExternalLink } from 'lucide-react';
import { useI18n } from '@/i18n';

/** Google AI Ultra 订阅通道的知情提示：额度来源、Unpaid Services 条款、7 天重登 */
export function GoogleAiUltraNotice() {
  const { t } = useI18n();
  return (
    <div
      data-enso="google-ai-ultra-notice"
      className="space-y-1.5 rounded-md border border-border/60 bg-muted/30 px-4 py-3 text-xs text-muted-foreground"
    >
      <p>{t(GOOGLE_AI_ULTRA_NOTICE.allowance)}</p>
      <p>{t(GOOGLE_AI_ULTRA_NOTICE.terms)}</p>
      <a
        href={GOOGLE_AI_ULTRA_TERMS_URL}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
      >
        <span>{t(GOOGLE_AI_ULTRA_NOTICE.termsLinkLabel)}</span>
        <ExternalLink className="size-3" />
      </a>
      <p>{t(GOOGLE_AI_ULTRA_NOTICE.relogin)}</p>
    </div>
  );
}
