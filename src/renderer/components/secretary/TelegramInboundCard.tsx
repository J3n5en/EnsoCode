import type { InboundMessage } from '@shared/secretary/inbound';
import { Send } from 'lucide-react';
import { CollapsibleMessageBody } from '@/components/chat/collapsibleMessage';
import { InboundImageList } from '@/components/chat/InboundImageList';
import { Markdown } from '@/components/chat/Markdown';
import { EnsoCard, EnsoStatusPill } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';

/** 手机/外部渠道发来的话：直接展示正文，附轻来源角标，回电脑看上下文无需逐条点开 */
export function TelegramInboundCard({ message }: { message: InboundMessage }) {
  const { t } = useI18n();
  const who = message.username ? `@${message.username}` : '';
  return (
    <EnsoCard
      variant="rail"
      accent="neutral"
      data-telegram-inbound={message.channel}
      className="w-full py-2.5 pr-3 pl-4 text-sm"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-medium text-muted-foreground">
        <Send className="size-3 shrink-0" />
        <EnsoStatusPill
          tone="neutral"
          label={
            message.channel === 'telegram'
              ? t('From Telegram')
              : t('From {{name}}', { name: message.title })
          }
          className="px-1.5 py-px text-[10.5px]"
        />
        {who && <span className="shrink-0 text-foreground">{who}</span>}
        {message.time && <span className="shrink-0 font-mono tabular-nums">· {message.time}</span>}
      </div>
      {message.body && (
        <div className="mt-1 break-words">
          <CollapsibleMessageBody contentKey={message.body}>
            <Markdown text={message.body} />
          </CollapsibleMessageBody>
        </div>
      )}
      {message.imageLines && (
        <div className="mt-1.5">
          <InboundImageList entries={message.imageLines} align="start" />
        </div>
      )}
    </EnsoCard>
  );
}
