import type { InboundMessage } from '@shared/secretary/inbound';
import { Send } from 'lucide-react';
import { CollapsibleMessageBody } from '@/components/chat/collapsibleMessage';
import { InboundImageList } from '@/components/chat/InboundImageList';
import { Markdown } from '@/components/chat/Markdown';
import { useI18n } from '@/i18n';

/** 手机/外部渠道发来的话：直接展示正文，附轻来源角标，回电脑看上下文无需逐条点开 */
export function TelegramInboundCard({ message }: { message: InboundMessage }) {
  const { t } = useI18n();
  const who = message.username ? `@${message.username}` : '';
  return (
    <div
      data-telegram-inbound={message.channel}
      className="w-full rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-sm"
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-muted-foreground">
        <Send className="size-3 shrink-0" />
        <span className="shrink-0">
          {message.channel === 'telegram'
            ? t('From Telegram')
            : t('From {{name}}', { name: message.title })}
        </span>
        {who && <span className="shrink-0 text-foreground">{who}</span>}
        {message.time && <span className="shrink-0">· {message.time}</span>}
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
    </div>
  );
}
